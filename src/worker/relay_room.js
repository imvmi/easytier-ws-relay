import { Buffer } from 'buffer';
import { createHeader, parseHeader } from './core/packet.js';
import {
  PacketType, HEADER_SIZE, MY_PEER_ID, MAX_MESSAGE_BYTES,
  HANDSHAKE_TIMEOUT_MS, PING_IDLE_MS, PEER_IDLE_TIMEOUT_MS,
  MAX_CONNS_PER_IP, AVOID_RELAY, BANNED_STATUS, MAX_ONLINE_PEERS, MAX_CONTROL_MSGS_PER_SEC, BLOCK_RELAY_DATA, DAILY_REQUEST_LIMIT, mayRelay,
} from './core/constants.js';
import { loadProtos } from './core/protos.js';
import { handleHandshake, handlePing, handleForwarding } from './core/basic_handlers.js';
import { handleRpcReq, handleRpcResp } from './core/rpc_handler.js';
import { PeerManager } from './core/peer_manager.js';
import { randomU64String } from './core/crypto.js';
import { hasValidDevicesToken, isAuthorizedDevicesRequest, isAuthorizedPath, isAuthorizedStatsRequest } from './core/config.js';
import { releaseSocket, saveSocketMeta } from './core/socket_meta.js';
import { debug } from './core/debug.js';
import { Stats, toPrometheus } from './core/stats.js';
import { IpBans } from './core/ip_bans.js';
import { InfoStore } from './core/info_store.js';
import { allowControlMessage } from './core/rate_limit.js';
import { purgeStalePieces } from './core/rpc_merger.js';

const WS_OPEN = 1;

export class RelayRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.types = loadProtos();
    this.stats = new Stats(state.storage);
    // Saving counters is the last thing before hibernation, so it also keeps those of the sockets.
    this.stats.beforeSave = () => this._openSockets()
      .filter((ws) => ws.relayedAt >= ws.metaSavedAt).forEach(saveSocketMeta);
    this.relayBlocked = BLOCK_RELAY_DATA;
    this.ipBans = new IpBans(state.storage);
    this.infoStore = new InfoStore(state.storage, this.types);
    this.peerManager = new PeerManager(this.infoStore, this.stats);
    this.peerManager.setTypes(this.types);

    // Restore sockets after hibernation to keep metadata
    this._openSockets().forEach((ws) => this._restoreSocket(ws));
    this.state.blockConcurrencyWhile(async () => {
      await this.stats.load();
      await this.ipBans.load();
      this._updateRelayBlock();
      await this.infoStore.restoreInto(this.peerManager);
    });
  }

  async fetch(request) {
    this.stats.add('requests');
    if (isAuthorizedStatsRequest(request, this.env)) return this._statsResponse(request);
    if (isAuthorizedDevicesRequest(request, this.env)) {
      return Response.json({ networks: this.peerManager.listDevices() }, { headers: { 'Cache-Control': 'no-store' } });
    }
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
    if (MAX_CONNS_PER_IP > 0 && clientIp
      && this._openSockets().filter((ws) => ws.clientIp === clientIp).length >= MAX_CONNS_PER_IP) {
      console.warn(`refusing connection: ${MAX_CONNS_PER_IP} already open from the same address`);
      this.stats.add('rejectedIpLimit');
      return new Response('Too many connections', { status: 429, headers: { 'Retry-After': '60' } });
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

  _statsResponse(request) {
    const sockets = this._openSockets();
    const peers = sockets.filter((ws) => ws.peerId);
    this.stats.samplePeers(peers.length);
    const snapshot = {
      now: {
        connections: sockets.length,
        onlinePeers: peers.length,
        networks: new Set(peers.map((ws) => ws.groupKey)).size,
        relayBlocked: this.relayBlocked,
        estimatedRequestsToday: this.stats.estimatedRequests(),
        dailyRequestLimit: DAILY_REQUEST_LIMIT,
      },
      today: this.stats.today,
      history: this.stats.history(),
      config: {
        blockRelayData: BLOCK_RELAY_DATA,
        avoidRelay: AVOID_RELAY,
        maxConnsPerIp: MAX_CONNS_PER_IP,
        maxOnlinePeers: MAX_ONLINE_PEERS,
        maxControlMsgsPerSec: MAX_CONTROL_MSGS_PER_SEC,
        deviceList: hasValidDevicesToken(this.env),
      },
    };
    const headers = { 'Cache-Control': 'no-store' };
    if (new URL(request.url).searchParams.get('format') === 'prometheus') {
      return new Response(toPrometheus(snapshot), { headers: { ...headers, 'Content-Type': 'text/plain; version=0.0.4' } });
    }
    return Response.json(snapshot, { headers });
  }

  // Relaying data is what uses up the daily quota. Stop it before the quota is gone, because then
  // Cloudflare would cut off everything. Returns whether peers need to hear about a change.
  _updateRelayBlock() {
    const blocked = BLOCK_RELAY_DATA || this.stats.isRelayQuotaSpent(DAILY_REQUEST_LIMIT);
    if (blocked === this.relayBlocked) return false;
    this.relayBlocked = blocked;
    console.warn(blocked ? 'daily request quota nearly spent: relaying data stops until 00:00 UTC' : 'relaying data resumes');
    this.peerManager.setPureP2PMode(blocked || AVOID_RELAY);
    return true;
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
    this.stats.add('requests');
    this.stats.samplePeers(this._openSockets().filter((ws) => ws.peerId).length);
    if (this._updateRelayBlock()) this.peerManager.broadcastRouteUpdate(this.types);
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
      this.stats.add('messages');
      if (this._updateRelayBlock()) this.peerManager.broadcastRouteUpdate(this.types);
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
      if (ws.lastSeen - ws.metaSavedAt > 1000) saveSocketMeta(ws);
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
      // Only the authenticated peer itself may talk to the server.
      if (!ws.peerId || header.fromPeerId !== ws.peerId) {
        console.warn(`[ws] drop packet type=${header.packetType} from=${header.fromPeerId} authenticated=${ws.peerId}`);
        return;
      }
      if (header.packetType === PacketType.Ping) {
        handlePing(ws, header, payload);
      } else if (header.toPeerId === MY_PEER_ID && header.packetType === PacketType.RpcReq) {
        handleRpcReq(ws, header, payload, this.types, this.peerManager);
      } else if (header.toPeerId === MY_PEER_ID && header.packetType === PacketType.RpcResp) {
        handleRpcResp(ws, header, payload, this.types, this.peerManager);
      }
    } catch (e) {
      console.error('relay_room message handling error:', e);
      try { ws.close(1011, 'internal error'); } catch (_) { }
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
    if (!mayRelay(packetType, this.relayBlocked)) {
      this.stats.add('blockedPackets');
      return;
    }
    handleForwarding(ws, header, buffer, this.types, this.peerManager);
  }

  async webSocketClose(ws) {
    this._drop(ws);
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
