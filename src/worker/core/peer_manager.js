import { Buffer } from 'buffer';
import { MY_PEER_ID, PacketType, MAX_PEERS_PER_GROUP, ROUTE_INFO_TTL_MS, ROUTE_INFO_UNREACHABLE_MS, BLOCK_RELAY_DATA } from './constants.js';
import { decodeConnBitmap, encodeConnBitmap } from './conn_bitmap.js';
import { Stats } from './stats.js';
import { encodeRouteInfo, encodeSyncRequest } from './route_info.js';
import { createHeader } from './packet.js';
import { wrapPacket, randomU64String } from './crypto.js';

const WS_OPEN = 1; // WebSocket.OPEN in CF runtime

function parseIpv4ToU32Be(ip) {
  const parts = String(ip).trim().split('.').map(x => Number(x));
  if (parts.length !== 4 || parts.some(x => !Number.isInteger(x) || x < 0 || x > 255)) {
    throw new Error(`Invalid IPv4: ${ip}`);
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function mask32FromLen(len) {
  const l = Number(len);
  if (!Number.isFinite(l) || l <= 0) return 0;
  if (l >= 32) return 0xFFFFFFFF >>> 0;
  return (0xFFFFFFFF << (32 - l)) >>> 0;
}

function deriveSameNetworkIpv4(peerAddr, networkLength, myPeerId) {
  const mask = mask32FromLen(networkLength);
  const net = (peerAddr >>> 0) & mask;
  const hostBits = 32 - Number(networkLength);
  if (!Number.isFinite(hostBits) || hostBits <= 1 || hostBits > 30) {
    return null;
  }
  const hostMax = (1 << hostBits) >>> 0;
  const peerHost = (peerAddr >>> 0) & (~mask >>> 0);
  let host = (Number(myPeerId) % 250) + 2;
  if (host >= hostMax) {
    host = (Number(myPeerId) % Math.max(hostMax - 2, 1)) + 1;
  }
  if (host === peerHost) {
    host = (host + 1) % hostMax;
    if (host === 0) host = 1;
  }
  return (net | host) >>> 0;
}

function makeInstId() {
  return {
    part1: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part2: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part3: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part4: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
  };
}

// The server's own versions must keep growing across hibernation, or clients ignore its updates as
// outdated.
const nextVersion = (current) => Math.max((current || 0) + 1, Math.floor(Date.now() / 1000));

// One instance per room. It holds sockets, which a Durable Object must not share with another
// one (nor with its own previous incarnation), so this must never become a module-level global.
export class PeerManager {
  // store: optional InfoStore
  constructor(store = null, stats = new Stats()) {
    this.store = store;
    this.stats = stats;
    this.networkDigests = new Map(); // network name -> digest of the peers currently in it
    this.peerCenterByGroup = new Map();
    this.lastPeerCenterClean = 0;
    this.peersByGroup = new Map(); // groupKey -> Map(peerId -> ws)
    this.peerInfosByGroup = new Map(); // groupKey -> Map(peerId -> peerInfo)
    // Who is connected to whom, as told by each connected peer about itself and the peers behind it:
    // groupKey -> Map(connected peerId -> Map(peerId -> { version, neighbors: Set }))
    this.linksByGroup = new Map();
    this.serverConnVersions = new Map(); // groupKey -> version of the server's own connections
    this.routeSessions = new Map(); // groupKey -> peerId -> session state
    this.types = null;

    this.allowVirtualIP = false;
    this.ipConfiguredByEnv = !!process.env.EASYTIER_IPV4_ADDR;
    this.netConfiguredByEnv = process.env.EASYTIER_NETWORK_LENGTH !== undefined;
    this.ipAutoAssigned = false;
    this.myInfo = null; // lazily initialized to avoid random in global scope
    this.sessionTtlMs = Number(process.env.EASYTIER_SESSION_TTL_MS || 3 * 60 * 1000);
    this.lastSessionCleanup = 0;

    this.pureP2PMode = (process.env.EASYTIER_DISABLE_RELAY === '1') || BLOCK_RELAY_DATA;
  }

  setTypes(types) {
    this.types = types;
  }

  ensureMyInfo() {
    if (this.myInfo) return this.myInfo;
    const myInfo = {
      peerId: MY_PEER_ID,
      instId: makeInstId(),
      cost: 1,
      version: nextVersion(0),
      featureFlag: {
        isPublicServer: true,
        avoidRelayData: this.pureP2PMode,
        kcpInput: false,
        noRelayKcp: false
      },
      networkLength: Number(process.env.EASYTIER_NETWORK_LENGTH || 24),
      easytierVersion: process.env.EASYTIER_VERSION || "cf-ws-relay",
      lastUpdate: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
      hostname: process.env.EASYTIER_HOSTNAME || "PublicServer_WorkerRelay",
      udpStunInfo: 0,
      peerRouteId: randomU64String(),
      groups: [],
    };

    if (this.allowVirtualIP) {
      const ipEnv = process.env.EASYTIER_IPV4_ADDR;
      if (ipEnv) {
        myInfo.ipv4Addr = { addr: parseIpv4ToU32Be(ipEnv) };
        this.ipAutoAssigned = false;
      } else if (process.env.EASYTIER_AUTO_IPV4_ADDR === '1') {
        const lastOctet = (Number(MY_PEER_ID) % 250) + 2;
        myInfo.ipv4Addr = { addr: parseIpv4ToU32Be(`10.0.0.${lastOctet}`) };
        this.ipAutoAssigned = true;
      }
    }

    this.myInfo = myInfo;
    return this.myInfo;
  }

  bumpMyInfoVersion() {
    const myInfo = this.ensureMyInfo();
    myInfo.version = (myInfo.version || 0) + 1;
    myInfo.lastUpdate = { seconds: Math.floor(Date.now() / 1000), nanos: 0 };
  }

  setPublicServerFlag(isPublicServer) {
    const myInfo = this.ensureMyInfo();
    const next = !!isPublicServer;
    const prev = !!(myInfo.featureFlag && myInfo.featureFlag.isPublicServer);
    myInfo.featureFlag = {
      ...myInfo.featureFlag,
      isPublicServer: next,
    };
    if (next !== prev) {
      this.bumpMyInfoVersion();
    }
  }

  setPureP2PMode(enabled) {
    const next = !!enabled;
    if (next === this.pureP2PMode) return;
    this.pureP2PMode = next;
    const myInfo = this.ensureMyInfo();
    myInfo.featureFlag = {
      ...myInfo.featureFlag,
      avoidRelayData: this.pureP2PMode,
    };
    this.bumpMyInfoVersion();
  }

  isPureP2PMode() {
    return !!this.pureP2PMode;
  }

  _getPeersMap(groupKey, create = false) {
    const k = String(groupKey || '');
    let m = this.peersByGroup.get(k);
    if (!m && create) {
      m = new Map();
      this.peersByGroup.set(k, m);
    }
    return m;
  }

  _getPeerInfosMap(groupKey, create = false) {
    const k = String(groupKey || '');
    let m = this.peerInfosByGroup.get(k);
    if (!m && create) {
      m = new Map();
      this.peerInfosByGroup.set(k, m);
    }
    return m;
  }

  _getSession(groupKey, peerId, create = false) {
    const now = Date.now();
    if (now - this.lastSessionCleanup > Math.max(30_000, Math.min(this.sessionTtlMs / 2, 120_000))) {
      this.cleanupSessions(now);
    }
    const gk = String(groupKey || '');
    let g = this.routeSessions.get(gk);
    if (!g && create) {
      g = new Map();
      this.routeSessions.set(gk, g);
    }
    if (!g) return null;
    let s = g.get(peerId);
    if (!s && create) {
      s = {
        mySessionId: null,
        dstSessionId: null,
        weAreInitiator: false,
        peerInfoVerMap: new Map(),
        foreignNetVer: 0,
        lastTouch: Date.now(),
        lastConnBitmapSig: null,
      };
      g.set(peerId, s);
    }
    if (s) s.lastTouch = Date.now();
    return s;
  }

  cleanupSessions(nowTs = Date.now()) {
    this.lastSessionCleanup = nowTs;
    const ttl = this.sessionTtlMs;
    for (const [gk, m] of this.routeSessions.entries()) {
      for (const [pid, s] of m.entries()) {
        if (nowTs - (s.lastTouch || 0) > ttl) {
          m.delete(pid);
        }
      }
      if (m.size === 0) this.routeSessions.delete(gk);
    }
  }

  onRouteSessionAck(groupKey, peerId, theirSessionId, weAreInitiator) {
    const s = this._getSession(groupKey, peerId, true);
    if (s.dstSessionId !== theirSessionId) {
      s.peerInfoVerMap.clear();
      s.foreignNetVer = 0;
      s.lastConnBitmapSig = null;
    }
    s.dstSessionId = theirSessionId;
    if (typeof weAreInitiator === 'boolean') {
      s.weAreInitiator = weAreInitiator;
    }
  }

  _bumpServerConns(groupKey) {
    this.serverConnVersions.set(groupKey, nextVersion(this.serverConnVersions.get(groupKey)));
  }

  addPeer(peerId, ws) {
    const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';
    const peers = this._getPeersMap(groupKey, true);
    if (!peers.has(peerId)) this._bumpServerConns(groupKey);
    peers.set(peerId, ws);
  }

  removePeer(ws) {
    const peerId = ws && ws.peerId;
    const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';
    if (!peerId) return false;
    const peers = this._getPeersMap(groupKey, false);
    // A replaced socket closes after its successor registered under the same id: leave that alone.
    if (!peers || peers.get(peerId) !== ws) return false;
    peers.delete(peerId);
    this._deleteInfo(groupKey, peerId);
    if (this.linksByGroup.get(groupKey)?.delete(peerId)) this.store?.deleteLinks(groupKey, peerId);
    const sessions = this.routeSessions.get(groupKey);
    if (sessions) {
      sessions.delete(peerId);
      if (sessions.size === 0) this.routeSessions.delete(groupKey);
    }
    this._bumpServerConns(groupKey);
    // Peers behind the one that left are gone with it, unless someone else leads to them.
    this._pruneInfos(groupKey, (pid) => !this.isReachable(groupKey, pid));

    if (peers.size === 0) {
      for (const pid of [...(this._getPeerInfosMap(groupKey, false)?.keys() || [])]) this._deleteInfo(groupKey, pid);
      this.networkDigests.delete(ws.domainName);
      this.peerCenterByGroup.delete(groupKey);
      this.peersByGroup.delete(groupKey);
      this.linksByGroup.delete(groupKey);
      this.peerInfosByGroup.delete(groupKey);
      this.serverConnVersions.delete(groupKey);
    }
    return true;
  }

  getPeerWs(peerId, groupKey) {
    const peers = this._getPeersMap(groupKey, false);
    return peers ? peers.get(peerId) : undefined;
  }

  // Takes over a peer's view of its connections. It is only trusted about itself and about peers
  // that it reaches without going through this server. Returns true if anything changed.
  updateLinks(groupKey, peerId, connBitmap) {
    const links = decodeConnBitmap(connBitmap, peerId, MY_PEER_ID, MAX_PEERS_PER_GROUP);
    if (!links) return false;
    if (!this.linksByGroup.has(groupKey)) this.linksByGroup.set(groupKey, new Map());
    const group = this.linksByGroup.get(groupKey);
    const signature = (m) => [...(m || [])].map(([pid, l]) => `${pid}:${l.version}:${[...l.neighbors].join()}`).sort().join('|');
    if (signature(group.get(peerId)) === signature(links)) return false;
    group.set(peerId, links);
    this.store?.putLinks(groupKey, peerId, links);
    return true;
  }

  restoreLinks(groupKey, peerId, links) {
    if (!this.getPeerWs(peerId, groupKey)) return false;
    if (!this.linksByGroup.has(groupKey)) this.linksByGroup.set(groupKey, new Map());
    this.linksByGroup.get(groupKey).set(peerId, links);
    return true;
  }

  // Connections of a peer: its own word if it is connected here, else the latest reported.
  _linksOf(groupKey, peerId) {
    const group = this.linksByGroup.get(groupKey);
    if (this.getPeerWs(peerId, groupKey)) return group?.get(peerId)?.get(peerId);
    let latest;
    for (const links of group?.values() || []) {
      const link = links.get(peerId);
      if (link && (!latest || link.version > latest.version)) latest = link;
    }
    return latest;
  }

  // True if peerId has no connection of its own and is reached through the peer `via`.
  isBehind(groupKey, peerId, via) {
    if (this.getPeerWs(peerId, groupKey)) return false;
    return !!this.linksByGroup.get(groupKey)?.get(via)?.has(peerId);
  }

  // The socket that leads to a peer: its own, or that of a connected peer it is behind.
  routeTo(groupKey, peerId) {
    const direct = this.getPeerWs(peerId, groupKey);
    if (direct) return direct;
    for (const [via, links] of this.linksByGroup.get(groupKey) || []) {
      if (links.has(peerId)) return this.getPeerWs(via, groupKey);
    }
    return undefined;
  }

  isReachable(groupKey, peerId) {
    return !!this.routeTo(groupKey, peerId);
  }

  // For the owner's device list. Networks are not named, and addresses and ids stay out of it.
  listDevices() {
    return [...this.peersByGroup.entries()].filter(([, peers]) => peers.size > 0).map(([groupKey, peers]) => {
      const infos = this._getPeerInfosMap(groupKey, false);
      const nameOf = (pid) => String(infos?.get(pid)?.hostname || '').slice(0, 64);
      const ids = new Set([...peers.keys(), ...(infos?.keys() || [])]);
      ids.delete(MY_PEER_ID);
      const neighbors = new Map([...ids].map((pid) => [pid, this._linksOf(groupKey, pid)?.neighbors || new Set()]));
      const devices = [...ids].filter((pid) => this.isReachable(groupKey, pid)).map((pid) => {
        const ws = peers.get(pid);
        const device = {
          name: nameOf(pid),
          directPeers: [...ids].filter((other) => other !== pid
            && (neighbors.get(pid).has(other) || neighbors.get(other).has(pid))).length,
        };
        if (ws) {
          return { ...device, connectedAt: ws.connectedAt, relayedBytes: ws.relayedBytes || 0, relayedAt: ws.relayedAt || 0 };
        }
        return { ...device, via: nameOf(this.routeTo(groupKey, pid).peerId) };
      });
      return { devices: devices.sort((a, b) => a.name.localeCompare(b.name)) };
    });
  }

  listPeerIdsInGroup(groupKey) {
    const peers = this._getPeersMap(groupKey, false);
    return peers ? Array.from(peers.keys()) : [];
  }

  listPeersInGroup(groupKey) {
    const peers = this._getPeersMap(groupKey, false);
    return peers ? Array.from(peers.entries()) : [];
  }

  _deleteInfo(groupKey, peerId) {
    const deleted = !!this._getPeerInfosMap(groupKey, false)?.delete(peerId);
    if (deleted) this.store?.deleteInfo(groupKey, peerId);
    return deleted;
  }

  // Re-register a socket after hibernation. The network's digest is part of its group key.
  restorePeer(ws) {
    this.networkDigests.set(ws.domainName, ws.groupKey.slice(ws.domainName.length + 1));
    this.addPeer(ws.peerId, ws);
  }

  // Put back a stored info. Returns false if its peer is no longer reachable.
  restoreInfo(groupKey, peerId, info, updatedAt) {
    if (!this.isReachable(groupKey, peerId)) return false;
    info.updatedAt = updatedAt;
    this._getPeerInfosMap(groupKey, true).set(peerId, info);
    return true;
  }

  // Deletes the infos of peers without a connection for which isGone returns true.
  _pruneInfos(groupKey, isGone) {
    let changed = false;
    for (const [pid, info] of [...(this._getPeerInfosMap(groupKey, false) || [])]) {
      if (!this.getPeerWs(pid, groupKey) && isGone(pid, info)) changed = this._deleteInfo(groupKey, pid) || changed;
    }
    return changed;
  }

  // Returns true if any info expired, in which case the group needs a route update.
  expireInfos(groupKey, now = Date.now()) {
    return this._pruneInfos(groupKey, (pid, info) => {
      const age = now - (info.updatedAt || 0);
      return age > (this.isReachable(groupKey, pid) ? ROUTE_INFO_TTL_MS : ROUTE_INFO_UNREACHABLE_MS);
    });
  }

  updatePeerInfo(groupKey, peerId, info) {
    const infos = this._getPeerInfosMap(groupKey, true);
    const isNew = !infos.has(peerId);
    // Cap the route table per network: a client can otherwise inject an unbounded number
    // of peer infos, which both grows memory without limit and makes every route push
    // O(N^2) (an N*N conn bitmap broadcast to the whole group). Existing peers stay updatable.
    if (isNew && infos.size >= MAX_PEERS_PER_GROUP) {
      return;
    }
    infos.set(peerId, info);
    info.updatedAt = Date.now();
    this.store?.putInfo(groupKey, peerId, info);

    if (this.allowVirtualIP && !this.ipConfiguredByEnv && this.ipAutoAssigned) {
      const myInfo = this.ensureMyInfo();
      const peerIpv4 = info && info.ipv4Addr && typeof info.ipv4Addr.addr === 'number' ? (info.ipv4Addr.addr >>> 0) : null;
      const peerNetLen = info && (info.networkLength || info.network_length);
      const netLen = Number(peerNetLen || myInfo.networkLength || 24);
      if (peerIpv4 !== null && Number.isFinite(netLen) && netLen > 0) {
        const derived = deriveSameNetworkIpv4(peerIpv4, netLen, MY_PEER_ID);
        if (derived !== null) {
          let changed = false;
          if (!this.netConfiguredByEnv) {
            if (myInfo.networkLength !== netLen) {
              myInfo.networkLength = netLen;
              changed = true;
            }
          }
          const prevAddr = myInfo.ipv4Addr && typeof myInfo.ipv4Addr.addr === 'number'
            ? (myInfo.ipv4Addr.addr >>> 0)
            : null;
          if (prevAddr !== derived) {
            myInfo.ipv4Addr = { addr: derived };
            changed = true;
          }

          if (changed) {
            this.bumpMyInfoVersion();
            this.ipAutoAssigned = false;
          }
        }
      }
    }
  }

  broadcastRouteUpdate(types, groupKey, excludePeerId, opts = {}) {
    const forceFull = opts.forceFull !== undefined ? !!opts.forceFull : true;
    if (groupKey !== undefined) {
      const peers = this._getPeersMap(groupKey, false);
      if (!peers) return;
      for (const [peerId, ws] of peers.entries()) {
        if (peerId === excludePeerId) continue;
        if (ws.readyState === WS_OPEN) {
          this.pushRouteUpdateTo(peerId, ws, types, { forceFull });
        }
      }
      return;
    }
    for (const [gk, peers] of this.peersByGroup.entries()) {
      for (const [peerId, ws] of peers.entries()) {
        if (peerId === excludePeerId) continue;
        if (ws.readyState === WS_OPEN) {
          this.pushRouteUpdateTo(peerId, ws, types, { forceFull });
        }
      }
    }
  }

  pushRouteUpdateTo(targetPeerId, ws, types, opts = {}) {
    const forceFull = !!opts.forceFull;
    const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';
    const session = this._getSession(groupKey, targetPeerId, true);
    const myInfo = this.ensureMyInfo();
    if (!ws.serverSessionId) {
      ws.serverSessionId = randomU64String();
    }
    session.mySessionId = ws.serverSessionId;
    const forceFullLocal = forceFull || !session.dstSessionId;

    const allPeers = new Set(this.listPeerIdsInGroup(groupKey));
    for (const links of this.linksByGroup.get(groupKey)?.values() || []) {
      for (const pid of links.keys()) allPeers.add(pid);
    }
    allPeers.add(targetPeerId);
    let relevantPeers = [MY_PEER_ID, ...Array.from(allPeers).filter(p => p !== MY_PEER_ID).sort((a, b) => Number(a) - Number(b))];
    // Defensive bound on the N*N conn bitmap regardless of how allPeers was populated.
    if (relevantPeers.length > MAX_PEERS_PER_GROUP + 1) {
      relevantPeers = relevantPeers.slice(0, MAX_PEERS_PER_GROUP + 1);
    }

    const peerInfosItems = [];
    for (const pid of relevantPeers) {
      const info = (pid === MY_PEER_ID)
        ? myInfo
        : (this._getPeerInfosMap(groupKey, false)?.get(pid));
      // Not announced yet. Sending a placeholder would make the peer itself believe that we already
      // have its info, and it would never send the real one.
      if (!info) continue;
      const version = info && info.version ? info.version : 1;
      const prev = forceFullLocal ? 0 : (session.peerInfoVerMap.get(pid) || 0);
      if (forceFullLocal || version > prev) {
        peerInfosItems.push(info);
        session.peerInfoVerMap.set(pid, version);
      }
    }

    let connBitmap = null;
    if (relevantPeers.length > 0) {
      // The server only speaks for itself. Everyone else's connections are passed on as told, with
      // their own versions, so that clients see direct links between peers. Version 0 = not told yet.
      const { peerIdVersions, bitmap: bitmapBuf } = encodeConnBitmap(relevantPeers, (pid) => {
        if (pid !== MY_PEER_ID) return this._linksOf(groupKey, pid) || { version: 0, neighbors: [] };
        return { version: this.serverConnVersions.get(groupKey) || nextVersion(0), neighbors: this.listPeerIdsInGroup(groupKey) };
      });
      const sig = `${peerIdVersions.map(p => `${p.peerId}:${p.version}`).join(',')}|${bitmapBuf.toString('hex')}`;
      if (sig !== session.lastConnBitmapSig) {
        session.lastConnBitmapSig = sig;
        connBitmap = { peerIds: peerIdVersions, bitmap: bitmapBuf };
      }
    }

    const foreignNetworkInfos = (() => {
      const mode = (process.env.EASYTIER_HANDSHAKE_MODE || 'foreign').toLowerCase();
      if (mode === 'same' || mode === 'same_network') return null;
      const version = session.foreignNetVer + 1;
      session.foreignNetVer = version;
      return {
        infos: [{
          key: {
            peerId: MY_PEER_ID,
            networkName: process.env.EASYTIER_PUBLIC_SERVER_NETWORK_NAME || 'dev-websocket-relay'
          },
          value: {
            foreignPeerIds: Array.from(allPeers),
            lastUpdate: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
            version,
            networkSecretDigest: Buffer.alloc(32),
            myPeerIdForThisNetwork: MY_PEER_ID
          }
        }]
      };
    })();

    const t = this.types;
    if (!t) {
      throw new Error('PeerManager types not set');
    }
    const reqPayload = {
      myPeerId: MY_PEER_ID,
      mySessionId: ws.serverSessionId,
      isInitiator: !!ws.weAreInitiator,
      connBitmap: connBitmap,
      foreignNetworkInfos: foreignNetworkInfos
    };

    const reqBytes = encodeSyncRequest(t, reqPayload, peerInfosItems.map((info) => encodeRouteInfo(t, info)));
    const rpcRequestPayload = { request: reqBytes, timeoutMs: 5000 };
    const rpcRequestBytes = t.RpcRequest.encode(rpcRequestPayload).finish();

    const rpcReqPacket = {
      fromPeer: MY_PEER_ID,
      toPeer: targetPeerId,
      transactionId: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
      descriptor: {
        domainName: ws.domainName || "public_server",
        protoName: 'OspfRouteRpc',
        serviceName: 'OspfRouteRpc',
        methodIndex: process.env.EASYTIER_OSPF_ROUTE_METHOD_INDEX ? Number(process.env.EASYTIER_OSPF_ROUTE_METHOD_INDEX) : 1
      },
      body: rpcRequestBytes,
      isRequest: true,
      totalPieces: 1,
      pieceIdx: 0,
      traceId: 0,
      compressionInfo: { algo: 1, acceptedAlgo: 1 }
    };

    const rpcPacketBytes = t.RpcPacket.encode(rpcReqPacket).finish();
    try {
      ws.send(wrapPacket(createHeader, MY_PEER_ID, targetPeerId, PacketType.RpcReq, rpcPacketBytes, ws));
    } catch (e) {
      // ignore
    }
  }
}
