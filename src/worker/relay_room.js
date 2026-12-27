import { Buffer } from 'buffer';
import { parseHeader, wrapPacket } from './core/packet.js';
import {
  PacketType, HEADER_SIZE, MY_PEER_ID, MAX_MESSAGE_BYTES,
  HANDSHAKE_TIMEOUT_MS, PING_IDLE_MS, PEER_IDLE_TIMEOUT_MS,
  BANNED_STATUS, BLOCK_RELAY_DATA, mayRelay,
} from './core/constants.js';
import { loadProtos } from './core/protos.js';
import { handleHandshake, handlePing, handleForwarding } from './core/basic_handlers.js';
import { handleRpcReq, handleRpcResp } from './core/rpc_handler.js';
import { PeerManager } from './core/peer_manager.js';
import { randomU64String } from './core/crypto.js';
import { isAuthorizedPath, isAuthorizedStatsRequest } from './core/config.js';
import { releaseSocket, saveSocketMeta } from './core/socket_meta.js';
import { debug } from './core/debug.js';
import { Stats, toPrometheus } from './core/stats.js';
import { IpBans } from './core/ip_bans.js';
import { Latencies } from './core/latencies.js';
import { OfflineDevices } from './core/offline_devices.js';
import { InfoStore } from './core/info_store.js';
import { allowControlMessage } from './core/rate_limit.js';
import { purgeStalePieces } from './core/rpc_merger.js';

const WS_OPEN = 1;
const PERSIST_INTERVAL_MS = 100;

export class EtWsRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.types = loadProtos();
    this.stats = new Stats(state.storage);
    this.ipBans = new IpBans(state.storage);
    this.infoStore = new InfoStore(state.storage, this.types);
    this.offlineDevices = new OfflineDevices(state.storage);
    this.peerManager = new PeerManager(this.infoStore, this.stats, this.offlineDevices);
    this.latencies = new Latencies(this.types, this.peerManager);

    this.persistedAt = 0;
    this.persistTimer = null;

    // Restore sockets after hibernation to keep metadata
    this._openSockets().forEach((ws) => this._restoreSocket(ws));
    this.state.blockConcurrencyWhile(async () => {
      // Also from sockets that are closing: that may be what woke the room.
      await this.stats.load(this.state.getWebSockets().map((ws) => ws.deserializeAttachment()?.stats).filter(Boolean));
      await this.ipBans.load();
      await this.offlineDevices.load();
      await this.infoStore.restoreInto(this.peerManager, this.stats.lastActive || Date.now());
    });
  }

  async fetch(request) {
    try {
      return await this._handleRequest(request);
    } finally {
      this._persist();
    }
  }

  // Call this after every event. Hibernation drops memory without notice, so what must survive it is
  // put into the socket attachments, which costs nothing. Only under load, when the last time was
  // just now, does it wait a moment: a pending timer keeps the room running, and that is billed.
  _persist() {
    if (this.persistTimer) return;
    const wait = this.persistedAt + PERSIST_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this._persistNow();
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this._persistNow();
    }, wait);
  }

  _persistNow() {
    this.persistedAt = Date.now();
    const sockets = this._openSockets();
    const { stats } = this;
    if (stats.isSaveDue()) {
      stats.save();
    } else if (stats.seq !== stats.savedSeq && !sockets.some((ws) => ws.stats?.seq === stats.seq)) {
      // Any open socket will do: when loading, the highest seq wins.
      if (sockets.length > 0) {
        sockets[0].stats = stats.snapshot();
        sockets[0].metaDirty = true;
      } else {
        stats.save();
      }
    }
    sockets.filter((ws) => ws.metaDirty).forEach(saveSocketMeta);
  }

  async _handleRequest(request) {
    this.stats.touch();
    if (isAuthorizedStatsRequest(request, this.env)) return this._statsResponse(request);
    const url = new URL(request.url);
    // Only the Worker itself sends this: it passes on no other POST request.
    if (request.method === 'POST' && url.pathname === '/rejected-tokens') {
      this.stats.add('rejectedToken', Number(url.searchParams.get('count')) || 0);
      return new Response(null, { status: 204 });
    }
    if (!isAuthorizedPath(url.pathname, this.env)) {
      return new Response('Not found', { status: 404 });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 400 });
    }

    // Set by Cloudflare and not forgeable by the client; absent in some local setups.
    const clientIp = request.headers.get('CF-Connecting-IP') || '';
    const bannedMs = this.ipBans.remainingMs(clientIp);
    if (bannedMs > 0) {
      return new Response('Refused', { status: BANNED_STATUS, headers: { 'Retry-After': String(Math.ceil(bannedMs / 1000)) } });
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    const client = pair[0];
    await this.handleSession(server, clientIp);

    return new Response(null, { status: 101, webSocket: client });
  }

  async handleSession(webSocket, clientIp) {
    this.state.acceptWebSocket(webSocket);
    this._initSocket(webSocket, { clientIp });
    saveSocketMeta(webSocket);
    await this._scheduleSweep();
  }

  async _statsResponse(request) {
    const wantsPrometheus = new URL(request.url).searchParams.get('format') === 'prometheus';
    const latencies = wantsPrometheus ? new Map() : await this.latencies.queryAll();
    const sockets = this._openSockets();
    const peers = sockets.filter((ws) => ws.peerId);
    this.stats.samplePeers(peers.length);
    const snapshot = {
      now: {
        connections: sockets.length,
        onlinePeers: peers.length,
        networks: new Set(peers.map((ws) => ws.groupKey)).size,
        relayBlocked: BLOCK_RELAY_DATA,
      },
      today: this.stats.today,
      history: this.stats.history(),
      networks: this.peerManager.listDevices(latencies),
      config: {
        blockRelayData: BLOCK_RELAY_DATA,
      },
    };
    const headers = { 'Cache-Control': 'no-store' };
    if (wantsPrometheus) {
      return new Response(toPrometheus(snapshot), { headers: { ...headers, 'Content-Type': 'text/plain; version=0.0.4' } });
    }
    return Response.json(snapshot, { headers });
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
    try {
      await this._sweep();
    } finally {
      this._persist();
    }
  }

  async _sweep() {
    const now = Date.now();
    this.stats.touch();
    this.stats.samplePeers(this._openSockets().filter((ws) => ws.peerId).length);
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
          ws.send(wrapPacket(MY_PEER_ID, ws.peerId, PacketType.Ping, Buffer.alloc(4)));
        }
      } catch (e) {
        console.error('sweep failed for a socket:', e.message);
      }
    }
    for (const groupKey of groups) {
      if (this.peerManager.expireInfos(groupKey)) {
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
      this.stats.touch();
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
      debug(`[ws] recv len=${buffer.length}`);
      // Bound per-frame memory before any parsing/decompression.
      if (buffer.length > MAX_MESSAGE_BYTES) {
        console.warn(`[ws] drop oversized message len=${buffer.length} max=${MAX_MESSAGE_BYTES}`);
        return;
      }
      // Frames already in flight when the room closed this socket.
      if (ws.readyState !== WS_OPEN) return;
      ws.lastSeen = Date.now();
      ws.metaDirty = true;
      const header = parseHeader(buffer);
      if (!header) {
        console.error(`[ws] parseHeader failed, len=${buffer.length}`);
        return;
      }
      debug(`[ws] header from=${header.fromPeerId} to=${header.toPeerId} type=${header.packetType} len=${header.len}`);
      const payload = buffer.subarray(HEADER_SIZE);

      const isForServer = header.toPeerId === MY_PEER_ID
        || header.packetType === PacketType.HandShake || header.packetType === PacketType.Ping;
      if (ws.peerId && !isForServer) {
        this._relay(ws, header, buffer);
        return;
      }

      // Unlike relaying, these cost the room real work, so they draw on the sender's budget.
      if (!allowControlMessage(ws)) {
        console.warn(`[ws] closing ${ws.peerId || 'unidentified socket'}: too many control messages`);
        this.stats.add('rateLimited');
        if (this.ipBans.strike(ws.clientIp)) {
          console.warn('refusing new connections from an address that keeps flooding');
          this.stats.add('autoBans');
        }
        this._drop(ws);
        ws.close(1008, 'rate limited');
        return;
      }
      if (header.packetType === PacketType.HandShake) {
        handleHandshake(ws, header, payload, this.types, this.peerManager);
        return;
      }
      // Only the authenticated peer itself may talk to the server. A peer behind it may just answer
      // the latency query, which is matched against the peer that was asked.
      const isAnswerFromBehind = header.packetType === PacketType.RpcResp && header.toPeerId === MY_PEER_ID
        && this.peerManager.isBehind(ws.groupKey, header.fromPeerId, ws.peerId);
      if (!ws.peerId || (header.fromPeerId !== ws.peerId && !isAnswerFromBehind)) {
        console.warn(`[ws] drop packet type=${header.packetType} from=${header.fromPeerId} authenticated=${ws.peerId}`);
        return;
      }
      if (header.packetType === PacketType.Ping) {
        handlePing(ws, header, payload);
      } else if (header.toPeerId === MY_PEER_ID && header.packetType === PacketType.RpcReq) {
        handleRpcReq(ws, header, payload, this.types, this.peerManager);
      } else if (header.toPeerId === MY_PEER_ID && header.packetType === PacketType.RpcResp) {
        handleRpcResp(ws, header, payload, this.types, this.latencies);
      }
    } catch (e) {
      console.error('relay_room message handling error:', e);
      try { ws.close(1011, 'internal error'); } catch (_) { }
    } finally {
      this._persist();
    }
  }

  // Pass a packet on to another peer, or drop it.
  _relay(ws, header, buffer) {
    const { fromPeerId, packetType } = header;
    // The source must be the authenticated peer, or a peer without a connection of its own that
    // is reached through this one. That blocks spoofing connected peers and impersonating the server.
    if (fromPeerId === MY_PEER_ID
      || (fromPeerId !== ws.peerId && !this.peerManager.isBehind(ws.groupKey, fromPeerId, ws.peerId))) {
      this.stats.add('spoofedPackets');
      return;
    }
    if (!mayRelay(packetType, BLOCK_RELAY_DATA)) {
      this.stats.add('blockedPackets');
      return;
    }
    handleForwarding(ws, header, buffer, this.types, this.peerManager);
  }

  async webSocketClose(ws) {
    this._drop(ws);
    this._persist();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  _initSocket(ws, meta = {}) {
    ws.peerId = meta.peerId || null;
    ws.clientIp = meta.clientIp || '';
    ws.groupKey = meta.groupKey || null;
    ws.domainName = meta.domainName || null;
    ws.connectedAt = meta.connectedAt || Date.now();
    ws.lastSeen = meta.lastSeen || Date.now();
    ws.pingedAt = meta.pingedAt || 0;
    ws.relayedBytes = meta.relayedBytes || 0;
    ws.relayedAt = meta.relayedAt || 0;
    ws.pushedAt = meta.pushedAt || 0;
    ws.stats = meta.stats;
    ws.metaDirty = false;
    ws.serverSessionId = meta.serverSessionId || randomU64String();
    ws.weAreInitiator = !!meta.weAreInitiator;
  }

  _restoreSocket(ws) {
    const meta = ws.deserializeAttachment ? (ws.deserializeAttachment() || {}) : {};
    this._initSocket(ws, meta);
    if (ws.peerId && ws.groupKey) {
      this.peerManager.restorePeer(ws);
    }
  }
}
