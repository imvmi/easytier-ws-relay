import { Buffer } from 'buffer';
import { MY_PEER_ID, PacketType, MAX_PEERS_PER_GROUP, ROUTE_INFO_TTL_MS, ROUTE_INFO_UNREACHABLE_MS } from './constants.js';
import { decodeConnBitmap, encodeConnBitmap } from './conn_bitmap.js';
import { OfflineDevices } from './offline_devices.js';
import { Stats } from './stats.js';
import { encodeRouteInfo, encodeSyncRequest } from './route_info.js';
import { wrapPacket } from './packet.js';
import root from './protos_generated.js';
import { randomU64String } from './crypto.js';

const { NatType } = root.common;

const WS_OPEN = 1; // WebSocket.OPEN in CF runtime

function makeInstId() {
  return {
    part1: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part2: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part3: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
    part4: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
  };
}

const formatIpv4 = (addr) => [24, 16, 8, 0].map((shift) => (addr >>> shift) & 255).join('.');

// The subnets a device shares, after its own mapping if it maps them. Clients leave out the /32 of a
// single address.
const MAX_LISTED_SUBNETS = 200;
const formatSubnets = (cidrs = []) => cidrs.slice(0, MAX_LISTED_SUBNETS)
  .map((cidr) => (cidr.includes('/') ? cidr : `${cidr}/32`).slice(0, 64));

const MAX_LISTED_PEERS = 50; // per device

const networkOf = (groupKey) => groupKey.slice(0, groupKey.lastIndexOf(':')); // without the digest

// What the device list shows of a device whether it is online or not.
const describe = (info) => ({
  name: String(info?.hostname || '').slice(0, 64),
  ipv4: info?.ipv4Addr ? formatIpv4(info.ipv4Addr.addr) : '',
  version: String(info?.easytierVersion || '').slice(0, 64),
});

// The server's own versions must keep growing across hibernation, or clients ignore its updates as
// outdated.
const nextVersion = (current) => Math.max((current || 0) + 1, Math.floor(Date.now() / 1000));

// One instance per room. It holds sockets, which a Durable Object must not share with another
// one (nor with its own previous incarnation), so this must never become a module-level global.
export class PeerManager {
  // store: optional InfoStore
  constructor(store = null, stats = new Stats(), offline = new OfflineDevices()) {
    this.store = store;
    this.stats = stats;
    this.offline = offline;
    this.networkDigests = new Map(); // network name -> digest of the peers currently in it
    this.peerCenterByGroup = new Map();
    this.lastPeerCenterClean = 0;
    this.peersByGroup = new Map(); // groupKey -> Map(peerId -> ws)
    this.peerInfosByGroup = new Map(); // groupKey -> Map(peerId -> peerInfo)
    // Who is connected to whom, as told by each connected peer about itself and the peers behind it:
    // groupKey -> Map(connected peerId -> Map(peerId -> { version, neighbors: Set }))
    this.linksByGroup = new Map();
    this.serverConnVersions = new Map(); // groupKey -> version of the server's own connections

    this.myInfo = null; // lazily initialized to avoid random in global scope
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
        avoidRelayData: true, // clients should relay through this server only as a last resort
      },
      networkLength: 24,
      easytierVersion: "cf-ws-relay",
      lastUpdate: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
      hostname: "PublicServer_WorkerRelay",
      peerRouteId: randomU64String(),
    };

    this.myInfo = myInfo;
    return this.myInfo;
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
    const lastSeen = ws.lastSeen || Date.now();
    peers.delete(peerId);
    this._deleteInfo(groupKey, peerId, lastSeen);
    if (this.linksByGroup.get(groupKey)?.delete(peerId)) this.store?.deleteLinks(groupKey, peerId);
    this._bumpServerConns(groupKey);
    // Peers behind the one that left are gone with it, unless someone else leads to them.
    this._pruneInfos(groupKey, (pid) => !this.isReachable(groupKey, pid), lastSeen);

    if (peers.size === 0) {
      for (const pid of [...(this._getPeerInfosMap(groupKey, false)?.keys() || [])]) this._deleteInfo(groupKey, pid, lastSeen);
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

  listGroups() {
    return [...this.peersByGroup.entries()].filter(([, peers]) => peers.size > 0).map(([groupKey]) => groupKey);
  }

  // Ids of the peers in a group that can be reached, connected here or behind another peer.
  listReachable(groupKey) {
    const ids = new Set([...this.listPeerIdsInGroup(groupKey), ...(this._getPeerInfosMap(groupKey, false)?.keys() || [])]);
    ids.delete(MY_PEER_ID);
    return [...ids].filter((pid) => this.isReachable(groupKey, pid));
  }

  // For the owner's device list, as the devices announced themselves. ipv4 and subnets are
  // addresses inside the network; public addresses, ids and the digest of the network secret stay out of it.
  // latencies: see Latencies.queryAll().
  listDevices(latencies = new Map()) {
    const networks = new Map(this.listGroups().map((groupKey) => (
      [networkOf(groupKey), { name: networkOf(groupKey), devices: this._listOnline(groupKey, latencies.get(groupKey)), offline: [] }])));
    const isOnline = (network, name) => !!networks.get(network)?.devices.some((d) => d.name === name);
    for (const { network, ...device } of this.offline.list(isOnline)) {
      if (!networks.has(network)) networks.set(network, { name: network, devices: [], offline: [] });
      networks.get(network).offline.push(device);
    }
    return [...networks.values()];
  }

  _listOnline(groupKey, latencyOf) {
    const infos = this._getPeerInfosMap(groupKey, false);
    const nameOf = (pid) => describe(infos?.get(pid)).name;
    const ids = this.listReachable(groupKey);
    const neighbors = new Map(ids.map((pid) => [pid, this._linksOf(groupKey, pid)?.neighbors || new Set()]));
    const isDirect = (a, b) => neighbors.get(a).has(b) || neighbors.get(b).has(a);
    return ids.map((pid) => {
      const ws = this.getPeerWs(pid, groupKey);
      const info = infos?.get(pid);
      const others = ids.filter((other) => other !== pid);
      const direct = others.filter((other) => isDirect(pid, other));
      const device = {
        ...describe(info),
        subnets: formatSubnets(info?.proxyCidrs),
        natType: NatType[info?.udpNatType] || 'Unknown',
        directPeers: direct.length,
        // Those without a direct connection first: they are what the owner looks for.
        peers: [...others.filter((other) => !isDirect(pid, other)), ...direct].slice(0, MAX_LISTED_PEERS)
          .map((other) => (isDirect(pid, other)
            ? { name: nameOf(other), direct: true, latencyMs: latencyOf?.(pid, other) }
            : { name: nameOf(other), direct: false })),
      };
      if (ws) {
        return { ...device, connectedAt: ws.connectedAt, relayedBytes: ws.relayedBytes || 0, relayedAt: ws.relayedAt || 0 };
      }
      return { ...device, via: nameOf(this.routeTo(groupKey, pid).peerId) };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  listPeerIdsInGroup(groupKey) {
    const peers = this._getPeersMap(groupKey, false);
    return peers ? Array.from(peers.keys()) : [];
  }

  // The info of a device goes when the device does, so this is where it becomes an offline one.
  _deleteInfo(groupKey, peerId, lastSeen = Date.now()) {
    const infos = this._getPeerInfosMap(groupKey, false);
    const info = infos?.get(peerId);
    if (!info) return false;
    infos.delete(peerId);
    this.store?.deleteInfo(groupKey, peerId);
    this._addOffline(groupKey, info, lastSeen);
    return true;
  }

  _addOffline(groupKey, info, lastSeen) {
    this.offline.add({ network: networkOf(groupKey), ...describe(info), lastSeen });
  }

  // Re-register a socket after hibernation. The network's digest is part of its group key.
  restorePeer(ws) {
    this.networkDigests.set(ws.domainName, ws.groupKey.slice(ws.domainName.length + 1));
    this.addPeer(ws.peerId, ws);
  }

  // Put back a stored info. Returns false if its peer is no longer reachable: it left while the room
  // was not running, for example during a deployment.
  restoreInfo(groupKey, peerId, info, updatedAt, lastActive = Date.now()) {
    if (!this.isReachable(groupKey, peerId)) {
      this._addOffline(groupKey, info, lastActive);
      return false;
    }
    info.updatedAt = updatedAt;
    this._getPeerInfosMap(groupKey, true).set(peerId, info);
    return true;
  }

  // Deletes the infos of peers without a connection for which isGone returns true.
  _pruneInfos(groupKey, isGone, lastSeen) {
    let changed = false;
    for (const [pid, info] of [...(this._getPeerInfosMap(groupKey, false) || [])]) {
      if (!this.getPeerWs(pid, groupKey) && isGone(pid, info)) changed = this._deleteInfo(groupKey, pid, lastSeen) || changed;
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
  }

  broadcastRouteUpdate(types, groupKey, excludePeerId) {
    for (const [peerId, ws] of this._getPeersMap(groupKey, false) || []) {
      if (peerId !== excludePeerId && ws.readyState === WS_OPEN) this.pushRouteUpdateTo(peerId, ws, types);
    }
  }

  pushRouteUpdateTo(targetPeerId, ws, types) {
    const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';
    const myInfo = this.ensureMyInfo();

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
      if (info) peerInfosItems.push(info);
    }

    // The server only speaks for itself. Everyone else's connections are passed on as told, with
    // their own versions, so that clients see direct links between peers. Version 0 = not told yet.
    const { peerIdVersions, bitmap } = encodeConnBitmap(relevantPeers, (pid) => {
      if (pid !== MY_PEER_ID) return this._linksOf(groupKey, pid) || { version: 0, neighbors: [] };
      return { version: this.serverConnVersions.get(groupKey) || nextVersion(0), neighbors: this.listPeerIdsInGroup(groupKey) };
    });

    const reqPayload = {
      myPeerId: MY_PEER_ID,
      mySessionId: ws.serverSessionId,
      isInitiator: !!ws.weAreInitiator,
      connBitmap: { peerIds: peerIdVersions, bitmap },
    };

    const reqBytes = encodeSyncRequest(types, reqPayload, peerInfosItems.map((info) => encodeRouteInfo(types, info)));
    const rpcRequestPayload = { request: reqBytes, timeoutMs: 5000 };
    const rpcRequestBytes = types.RpcRequest.encode(rpcRequestPayload).finish();

    const rpcReqPacket = {
      fromPeer: MY_PEER_ID,
      toPeer: targetPeerId,
      transactionId: Number(BigInt.asUintN(32, BigInt(randomU64String()))),
      descriptor: {
        domainName: ws.domainName || "public_server",
        protoName: 'OspfRouteRpc',
        serviceName: 'OspfRouteRpc',
        methodIndex: 1
      },
      body: rpcRequestBytes,
      isRequest: true,
      totalPieces: 1,
      pieceIdx: 0,
      traceId: 0,
      compressionInfo: { algo: 1, acceptedAlgo: 1 }
    };

    const rpcPacketBytes = types.RpcPacket.encode(rpcReqPacket).finish();
    try {
      ws.send(wrapPacket(MY_PEER_ID, targetPeerId, PacketType.RpcReq, rpcPacketBytes));
      ws.pushedAt = Date.now();
      ws.metaDirty = true;
    } catch (e) {
      // ignore
    }
  }
}
