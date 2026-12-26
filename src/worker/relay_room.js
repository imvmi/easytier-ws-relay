import { Buffer } from 'buffer';
import { createHeader, parseHeader } from './core/packet.js';
import {
  PacketType, HEADER_SIZE, MY_PEER_ID, MAX_MESSAGE_BYTES,
  HANDSHAKE_TIMEOUT_MS, PING_IDLE_MS, PEER_IDLE_TIMEOUT_MS,
} from './core/constants.js';
import { loadProtos } from './core/protos.js';
import { handleHandshake, handlePing, handleForwarding } from './core/basic_handlers.js';
import { handleRpcReq, handleRpcResp } from './core/rpc_handler.js';
import { PeerManager } from './core/peer_manager.js';
import { randomU64String } from './core/crypto.js';
import { isAuthorizedPath } from './core/config.js';
import { releaseSocket, saveSocketMeta } from './core/socket_meta.js';
import { InfoStore } from './core/info_store.js';
import { purgeStalePieces } from './core/rpc_merger.js';

const WS_OPEN = 1;

export class RelayRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.types = loadProtos();
    this.infoStore = new InfoStore(state.storage, this.types);
    this.peerManager = new PeerManager(this.infoStore);
    this.peerManager.setTypes(this.types);

    // Restore sockets after hibernation to keep metadata
    this._openSockets().forEach((ws) => this._restoreSocket(ws));
    this.state.blockConcurrencyWhile(() => this.infoStore.restoreInto(this.peerManager));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (!isAuthorizedPath(url.pathname, this.env)) {
      return new Response('Not found', { status: 404 });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 400 });
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    const client = pair[0];
    await this.handleSession(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async handleSession(webSocket) {
    this.state.acceptWebSocket(webSocket);
    this._initSocket(webSocket);
    saveSocketMeta(webSocket);
    await this._scheduleSweep();
  }

  // When this socket next needs attention: handshake deadline, ping, or idle timeout.
  _deadline(ws) {
    if (!ws.peerId) return ws.connectedAt + HANDSHAKE_TIMEOUT_MS;
    if (ws.pingedAt > ws.lastSeen) return ws.lastSeen + PEER_IDLE_TIMEOUT_MS;
    return ws.lastSeen + PING_IDLE_MS;
  }

  _openSockets() {
    return this.state.getWebSockets().filter((ws) => ws.readyState === WS_OPEN);
  }

  // An alarm, unlike setInterval, lets the object hibernate in between.
  async _scheduleSweep() {
    const deadlines = this._openSockets().map((ws) => this._deadline(ws));
    if (deadlines.length === 0) return;
    const next = Math.max(Math.min(...deadlines), Date.now() + 1000);
    const current = await this.state.storage.getAlarm();
    if (current === null || current > next) await this.state.storage.setAlarm(next);
  }

  async alarm() {
    const now = Date.now();
    const groups = new Set();
    for (const ws of this._openSockets()) {
      try {
        purgeStalePieces(ws, now);
        if (ws.peerId) groups.add(ws.groupKey);
        if (now < this._deadline(ws)) continue;
        if (!ws.peerId || ws.pingedAt > ws.lastSeen) {
          console.warn(`[ws] closing ${ws.peerId ? `silent peer ${ws.peerId}` : 'socket without handshake'}`);
          this._drop(ws);
          ws.close(1001, 'timeout');
        } else {
          ws.pingedAt = now;
          saveSocketMeta(ws);
          const payload = Buffer.alloc(4);
          ws.send(Buffer.concat([createHeader(MY_PEER_ID, ws.peerId, PacketType.Ping, payload.length), payload]));
        }
      } catch (e) {
        console.error('sweep failed for a socket:', e.message);
      }
    }
    for (const groupKey of groups) {
      if (this.peerManager.expireReportedInfos(groupKey)) {
        this.peerManager.broadcastRouteUpdate(this.types, groupKey);
      }
    }
    await this._scheduleSweep();
  }

  _drop(ws) {
    if (!ws.peerId) return;
    const groupKey = ws.groupKey;
    if (releaseSocket(this.peerManager, ws)) {
      try {
        this.peerManager.broadcastRouteUpdate(this.types, groupKey);
      } catch (_) { }
    }
  }

  async webSocketMessage(ws, message) {
    try {
      let buffer = null;
      if (message instanceof ArrayBuffer) {
        buffer = Buffer.from(message);
      } else if (message instanceof Uint8Array) {
        buffer = Buffer.from(message);
      } else if (ArrayBuffer.isView(message) && message.buffer) {
        buffer = Buffer.from(message.buffer);
      } else {
        console.warn('[ws] unsupported message type', typeof message);
        return;
      }
      console.log(`[ws] recv len=${buffer.length}`);
      // Bound per-frame memory before any parsing/decompression.
      if (buffer.length > MAX_MESSAGE_BYTES) {
        console.warn(`[ws] drop oversized message len=${buffer.length} max=${MAX_MESSAGE_BYTES}`);
        return;
      }
      ws.lastSeen = Date.now();
      if (ws.lastSeen - ws.metaSavedAt > 1000) saveSocketMeta(ws);
      const header = parseHeader(buffer);
      if (!header) {
        console.error(`[ws] parseHeader failed, len=${buffer.length}`);
        return;
      }
      console.log(`[ws] header from=${header.fromPeerId} to=${header.toPeerId} type=${header.packetType} len=${header.len}`);
      const payload = buffer.subarray(HEADER_SIZE);

      // Security gate: only a HandShake may arrive before a peer identity exists.
      // For every other packet the sender must have completed a handshake, and the
      // frame's source id must equal this socket's authenticated peer id. This blocks
      // source spoofing, impersonating the server (MY_PEER_ID), and pre-handshake
      // RPC/forwarding (topology read + route injection) from an un-authenticated socket.
      if (header.packetType !== PacketType.HandShake) {
        if (!ws.peerId) {
          console.warn(`[ws] drop packet type=${header.packetType} before handshake`);
          return;
        }
        if (header.fromPeerId !== ws.peerId || header.fromPeerId === MY_PEER_ID) {
          console.warn(`[ws] drop spoofed packet: from=${header.fromPeerId} authenticated=${ws.peerId}`);
          return;
        }
      }

      switch (header.packetType) {
        case PacketType.HandShake:
          handleHandshake(ws, header, payload, this.types, this.peerManager);
          break;
        case PacketType.Ping:
          handlePing(ws, header, payload);
          break;
        case PacketType.RpcReq:
          if (header.toPeerId !== PacketType.Invalid && header.toPeerId !== undefined && header.toPeerId !== null && header.toPeerId !== 0 && header.toPeerId !== PacketType.Invalid && header.toPeerId !== undefined && header.toPeerId !== null && header.toPeerId !== 0 && header.toPeerId !== PacketType.Invalid) {
            // fallthrough handled below; guard keeps eslint quiet
          }
          if (header.toPeerId === PacketType.Invalid /* never true */) {
            // no-op
          }
          if (header.toPeerId === undefined || header.toPeerId === null) {
            handleRpcReq(ws, header, payload, this.types, this.peerManager);
            break;
          }
          if (header.toPeerId === MY_PEER_ID) {
            handleRpcReq(ws, header, payload, this.types, this.peerManager);
            break;
          }
          handleForwarding(ws, header, buffer, this.types, this.peerManager);
          break;
        case PacketType.RpcResp:
          if (header.toPeerId === undefined || header.toPeerId === null || header.toPeerId === MY_PEER_ID) {
            handleRpcResp(ws, header, payload, this.types, this.peerManager);
            break;
          }
          // If toPeerId is not MY_PEER_ID, forward to the target peer
          if (header.packetType !== PacketType.Data) {
            console.log(`[ws] -> forward RpcResp type=${header.packetType} from=${header.fromPeerId} to=${header.toPeerId} len=${payload.length}`);
          }
          handleForwarding(ws, header, buffer, this.types, this.peerManager);
          break;
        case PacketType.Data:
        default:
          if (header.packetType !== PacketType.Data) {
            console.log(`[ws] -> forward type=${header.packetType} len=${payload.length}`);
          }
          handleForwarding(ws, header, buffer, this.types, this.peerManager);
      }
    } catch (e) {
      console.error('relay_room message handling error:', e);
      try { ws.close(1011, 'internal error'); } catch (_) { }
    }
  }

  async webSocketClose(ws) {
    this._drop(ws);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  _initSocket(ws, meta = {}) {
    ws.peerId = meta.peerId || null;
    ws.groupKey = meta.groupKey || null;
    ws.domainName = meta.domainName || null;
    ws.connectedAt = meta.connectedAt || Date.now();
    ws.lastSeen = meta.lastSeen || Date.now();
    ws.pingedAt = meta.pingedAt || 0;
    ws.metaSavedAt = 0;
    ws.serverSessionId = meta.serverSessionId || randomU64String();
    ws.weAreInitiator = !!meta.weAreInitiator;
    ws.crypto = { enabled: false };
  }

  _restoreSocket(ws) {
    const meta = ws.deserializeAttachment ? (ws.deserializeAttachment() || {}) : {};
    this._initSocket(ws, meta);
    
    if (ws.peerId && ws.groupKey) {
      this.peerManager.restorePeer(ws);
    }
  }
}
