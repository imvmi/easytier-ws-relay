import { MY_PEER_ID, PacketType, MAX_PEERS_PER_GROUP, ROUTE_REPEAT_MS } from './constants.js';
import { wrapPacket } from './packet.js';
import { sha256 } from './crypto.js';
import { readRouteInfos } from './route_info.js';
import { debug } from './debug.js';
import { mergeRpcPieces } from './rpc_merger.js';

// The only compression the protocol defines is Zstd. We never offer it (acceptedAlgo is None), so
// official clients do not send it, and there is no decompressor to attack.
const COMPRESSION_NONE = 1;
const isCompressed = (packet) => (packet.compressionInfo?.algo || 0) > COMPRESSION_NONE;

// Official clients put the bare service name into both fields.
const isService = (descriptor, name) => descriptor?.serviceName === name && descriptor.protoName === name;

const PEER_CENTER_TTL_MS = 180_000;
const PEER_CENTER_CLEAN_INTERVAL = Math.max(30_000, Math.min(PEER_CENTER_TTL_MS / 2, 120_000));

function getPeerCenterState(pm, groupKey) {
  const k = String(groupKey || '');
  let s = pm.peerCenterByGroup.get(k);
  if (!s) {
    s = {
      globalPeerMap: new Map(),
      digest: '0',
      lastTouch: Date.now(), // or the cleanup below would discard it right away
    };
    pm.peerCenterByGroup.set(k, s);
  }
  const now = Date.now();
  if (now - pm.lastPeerCenterClean > PEER_CENTER_CLEAN_INTERVAL) {
    cleanPeerCenterState(pm, now);
  }
  s.lastTouch = Date.now();
  return s;
}

function cleanPeerCenterState(pm, now = Date.now()) {
  pm.lastPeerCenterClean = now;
  for (const [gk, s] of pm.peerCenterByGroup.entries()) {
    for (const [pid, info] of s.globalPeerMap.entries()) {
      if (now - (info.lastSeen || 0) > PEER_CENTER_TTL_MS) {
        s.globalPeerMap.delete(pid);
      }
    }
    if (now - (s.lastTouch || 0) > PEER_CENTER_TTL_MS && s.globalPeerMap.size === 0) {
      pm.peerCenterByGroup.delete(gk);
    }
  }
}

function calcPeerCenterDigestFromMap(mapObj) {
  const h = sha256();
  const keys = Object.keys(mapObj).sort();
  for (const k of keys) {
    h.update(k);
    const directPeers = mapObj[k].directPeers || {};
    const dKeys = Object.keys(directPeers).sort();
    for (const dk of dKeys) {
      h.update(dk);
      const v = directPeers[dk];
      h.update(Buffer.from(String(v && v.latencyMs !== undefined ? v.latencyMs : 0)));
    }
  }
  const b = h.digest();
  let x = 0n;
  for (let i = 0; i < 8; i++) {
    x = (x << 8n) | BigInt(b[i]);
  }
  const u64 = x & 0xFFFFFFFFFFFFFFFFn;
  return u64.toString();
}

function buildPeerCenterResponseMap(pm, groupKey, state) {
  const out = {};
  const set = new Set(pm.listPeerIdsInGroup(groupKey));
  const infos = pm._getPeerInfosMap(groupKey, false);
  if (infos) {
    for (const pid of infos.keys()) set.add(pid);
  }
  for (const peerId of set) {
    const key = String(peerId);
    const existing = state.globalPeerMap.get(key);
    out[key] = existing ? { ...existing } : { directPeers: {} };
    if (!out[key].directPeers) out[key].directPeers = {};
    out[key].directPeers[String(MY_PEER_ID)] = { latencyMs: 0 };
  }
  return out;
}

function sendRpcResponse(ws, toPeerId, reqRpcPacket, types, responseBodyBytes) {
  if (!ws || ws.readyState !== 1) { // WS_OPEN
    console.error(`sendRpcResponse aborted: socket not open (readyState=${ws ? ws.readyState : 'nil'}) toPeer=${toPeerId}`);
    return;
  }
  const rpcResponsePayload = {
    response: responseBodyBytes,
    error: null,
    runtimeUs: 0,
  };
  const rpcResponseBytes = types.RpcResponse.encode(rpcResponsePayload).finish();

  const rpcRespPacket = {
    fromPeer: MY_PEER_ID,
    toPeer: toPeerId,
    transactionId: reqRpcPacket.transactionId,
    descriptor: reqRpcPacket.descriptor,
    body: rpcResponseBytes,
    isRequest: false,
    totalPieces: 1,
    pieceIdx: 0,
    traceId: reqRpcPacket.traceId,
    compressionInfo: { algo: COMPRESSION_NONE, acceptedAlgo: COMPRESSION_NONE },
  };
  const rpcPacketBytes = types.RpcPacket.encode(rpcRespPacket).finish();
  const buf = wrapPacket(MY_PEER_ID, toPeerId, PacketType.RpcResp, rpcPacketBytes);
  try {
    ws.send(buf);
    debug(`RpcResp -> to=${toPeerId} txLen=${buf.length} `);
  } catch (e) {
    console.error(`sendRpcResponse to ${toPeerId} failed: ${e.message}`);
    // Re-throw to ensure caller knows the send failed
    throw new Error(`Failed to send RPC response to ${toPeerId}: ${e.message}`);
  }
}

export function handleRpcReq(ws, header, payload, types, pm) {
  try {
    const rpcPacket = mergeRpcPieces(ws, types.RpcPacket.decode(payload));
    if (!rpcPacket) return;

    if (isCompressed(rpcPacket)) {
      console.warn(`drop compressed RPC from ${header.fromPeerId}`);
      return;
    }
    const descriptor = rpcPacket.descriptor;

    const innerReqBody = types.RpcRequest.decode(rpcPacket.body).request;

    // Method indexes start at 1, in the order of the .proto service definition.
    if (isService(descriptor, 'PeerCenterRpc')) {
      const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';
      const state = getPeerCenterState(pm, groupKey);
      if (descriptor.methodIndex === 1) {
        const req = types.ReportPeersRequest.decode(innerReqBody);
        const myPeerId = header.fromPeerId; // authenticated, unlike req.myPeerId
        const peers = req.peerInfos || { directPeers: {} };

        const directPeers = {};
        if (peers.directPeers) {
          for (const [dstPeerId, info] of Object.entries(peers.directPeers).slice(0, MAX_PEERS_PER_GROUP)) {
            directPeers[String(dstPeerId)] = { latencyMs: (info && typeof info.latencyMs === 'number') ? info.latencyMs : 0 };
          }
        }
        state.globalPeerMap.set(String(myPeerId), { directPeers, lastSeen: Date.now() });

        const snapshot = buildPeerCenterResponseMap(pm, groupKey, state);
        state.digest = calcPeerCenterDigestFromMap(snapshot);

        const respBytes = types.ReportPeersResponse.encode({}).finish();
        sendRpcResponse(ws, header.fromPeerId, rpcPacket, types, respBytes);
        return;
      }

      if (descriptor.methodIndex === 2) {
        const req = types.GetGlobalPeerMapRequest.decode(innerReqBody);
        const reqDigest = req.digest !== undefined && req.digest !== null ? String(req.digest) : '0';
        if (reqDigest === state.digest && reqDigest !== '0') {
          const respBytes = types.GetGlobalPeerMapResponse.encode({}).finish();
          sendRpcResponse(ws, header.fromPeerId, rpcPacket, types, respBytes);
          return;
        }

        const snapshot = buildPeerCenterResponseMap(pm, groupKey, state);
        state.digest = calcPeerCenterDigestFromMap(snapshot);
        const respBytes = types.GetGlobalPeerMapResponse.encode({
          globalPeerMap: snapshot,
          digest: state.digest,
        }).finish();
        sendRpcResponse(ws, header.fromPeerId, rpcPacket, types, respBytes);
        return;
      }

      debug(`Unhandled PeerCenterRpc methodIndex=${descriptor.methodIndex}`);
      return;
    }

    if (isService(descriptor, 'OspfRouteRpc')) {
      const req = types.SyncRouteInfoRequest.decode(innerReqBody);
      const fromPeerId = header.fromPeerId;
      debug(`RPC Request descriptor from ${fromPeerId}: domain=${descriptor.domainName}, method=${descriptor.methodIndex}`);
      if (req.peerInfos) req.peerInfos.items = readRouteInfos(types, innerReqBody);
      const peerInfosCount = req.peerInfos ? req.peerInfos.items.length : 0;
      const hasConnBitmap = !!req.connBitmap;
      debug(`SyncRouteInfo details: SessionID=${req.mySessionId}, Initiator=${req.isInitiator}, PeerInfosCount=${peerInfosCount}, HasConnBitmap=${hasConnBitmap}`);
      if (descriptor.methodIndex === 1) {
        handleSyncRouteInfo(ws, fromPeerId, rpcPacket, req, types, pm);
        return;
      }
      debug(`Unhandled OspfRouteRpc methodIndex=${descriptor.methodIndex}`);
      return;
    }

    debug(`Unhandled RPC Service: ${descriptor?.serviceName}`);

  } catch (e) {
    console.error('RPC Decode error:', e);
  }
}

// Answers to our route updates and latency queries.
export function handleRpcResp(ws, header, payload, types, latencies) {
  try {
    debug(`RpcResp <- from=${header.fromPeerId} to=${header.toPeerId} len=${payload.length} packetType=${header.packetType} forwardCounter=${header.forwardCounter}`);
    const rpcPacket = mergeRpcPieces(ws, types.RpcPacket.decode(payload));
    if (!rpcPacket) return;

    if (isCompressed(rpcPacket)) {
      console.warn(`drop compressed RPC from ${header.fromPeerId}`);
      return;
    }

    const { error, response } = types.RpcResponse.decode(rpcPacket.body);
    if (latencies.handleResponse(ws.groupKey, header.fromPeerId, rpcPacket.transactionId, response)) return;
    if (error.length > 0) {
      console.warn(`RpcResp error from ${header.fromPeerId}`);
    }
  } catch (e) {
    console.error('RPC Resp Decode error:', e);
  }
}

function handleSyncRouteInfo(ws, fromPeerId, reqRpcPacket, syncReq, types, pm) {
  const groupKey = ws && ws.groupKey ? String(ws.groupKey) : '';

  if (syncReq && typeof syncReq.isInitiator === 'boolean') {
    ws.weAreInitiator = !syncReq.isInitiator;
  }

  let changed = !!syncReq.connBitmap && pm.updateLinks(groupKey, fromPeerId, syncReq.connBitmap);
  if (syncReq.peerInfos && syncReq.peerInfos.items) {
    const items = syncReq.peerInfos.items;
    if (items.length > MAX_PEERS_PER_GROUP) {
      console.warn(`SyncRouteInfo from ${fromPeerId} carries ${items.length} peer infos; processing only ${MAX_PEERS_PER_GROUP}`);
    }
    items.slice(0, MAX_PEERS_PER_GROUP).forEach(info => {
      const pid = info.peerId;
      if (pid === MY_PEER_ID) return;
      const prev = pm._getPeerInfosMap(groupKey, false)?.get(pid);
      if (pid !== fromPeerId) {
        // A connected peer speaks for itself, and a known one behind another peer is described by
        // the peer that leads to it. Everyone else only echoes what they learned from us.
        if (pm.getPeerWs(pid, groupKey)) return;
        if (prev && !pm.isBehind(groupKey, pid, fromPeerId)) return;
      }
      pm.updatePeerInfo(groupKey, pid, info);
      if (!prev || prev.version !== info.version || String(prev.peerRouteId) !== String(info.peerRouteId)) changed = true;
    });
  }

  const respPayload = {
    isInitiator: !syncReq.isInitiator,
    sessionId: ws.serverSessionId
  };
  const respBytes = types.SyncRouteInfoResponse.encode(respPayload).finish();

  try {
    sendRpcResponse(ws, fromPeerId, reqRpcPacket, types, respBytes);
    debug(`Sent SyncRouteInfoResponse to peer ${fromPeerId}, transactionId=${reqRpcPacket.transactionId}`);
  } catch (e) {
    console.error(`CRITICAL: Failed to send SyncRouteInfoResponse to peer ${fromPeerId}: ${e.message}`);
    // Don't rethrow - we want the RPC to complete even if pushRouteUpdateTo fails
  }

  // Push our current route info back to a requester that had something to tell. Each push makes the
  // client answer, so an empty sync only gets one when the last is a while ago.
  const isEmpty = !syncReq.connBitmap && !syncReq.peerInfos?.items?.length;
  if (!isEmpty || Date.now() - (ws.pushedAt || 0) >= ROUTE_REPEAT_MS) {
    try {
      pm.pushRouteUpdateTo(fromPeerId, ws, types);
      debug(`Successfully pushed route update to peer ${fromPeerId}`);
    } catch (e) {
      console.error(`Failed to push route update to peer ${fromPeerId}:`, e);
    }
  }

  if (changed) {
    try {
      pm.broadcastRouteUpdate(types, groupKey, fromPeerId);
      debug(`Successfully broadcast route update for group ${groupKey}`);
    } catch (e) {
      console.error(`Failed to broadcast route update for group ${groupKey}:`, e);
    }
  }
}
