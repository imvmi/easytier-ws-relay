import { MAGIC, VERSION, MY_PEER_ID, PacketType, PEER_TAKEOVER_STALE_MS } from './constants.js';
import { createHeader } from './packet.js';
import { getPeerManager } from './peer_manager.js';
import { wrapPacket, randomU64String } from './crypto.js';

const WS_OPEN = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;

// Record the first registered digest per network name; later mismatched digest will be rejected
const networkDigestRegistry = new Map();

export function handleHandshake(ws, header, payload, types) {
  try {
    const req = types.HandshakeRequest.decode(payload);

    if (req.magic !== MAGIC) {
      console.error('Invalid magic');
      ws.close();
      return;
    }

    // MY_PEER_ID identifies the server itself; a client must never claim it, or it could
    // impersonate the server and push forged route updates to other peers.
    if (req.myPeerId === MY_PEER_ID) {
      console.error('Rejecting handshake: reserved server peer id');
      ws.close();
      return;
    }

    const clientNetworkName = req.networkName || '';
    const clientDigest = req.networkSecretDigrest ? Buffer.from(req.networkSecretDigrest) : Buffer.alloc(0);
    const digestHex = clientDigest.toString('hex');
    const existingDigest = networkDigestRegistry.get(clientNetworkName);
    if (existingDigest && existingDigest !== digestHex) {
      // Never log the digests themselves: they are the network's shared authenticator.
      console.error(`Rejecting handshake from ${req.myPeerId}: network secret digest mismatch for network "${clientNetworkName}"`);
      ws.close();
      return;
    }
    if (!existingDigest) {
      networkDigestRegistry.set(clientNetworkName, digestHex);
    }
    const groupDigest = networkDigestRegistry.get(clientNetworkName) || '';
    const groupKey = `${clientNetworkName}:${groupDigest}`;
    const serverNetworkName = process.env.EASYTIER_PUBLIC_SERVER_NETWORK_NAME || 'public_server';
    const digest = new Uint8Array(32);

    ws.domainName = clientNetworkName;

    const respPayload = {
      magic: MAGIC,
      myPeerId: MY_PEER_ID,
      version: VERSION,
      features: ["node-server-v1"],
      networkName: serverNetworkName,
      networkSecretDigrest: digest
    };

    const pm = getPeerManager();
    // Anti-hijack: refuse to take over a peer id that is already held by another peer, so a
    // second client can't seize someone's id and intercept their unicast traffic. But a client
    // that drops without a close handshake leaves a socket that stays "open" on the server for
    // ~50s, which would otherwise lock the real peer out of reconnecting that whole time. So we
    // only reject while the existing socket is demonstrably alive — i.e. it has sent us
    // something within the keepalive window (a live peer sends keepalive/traffic well inside
    // it). If it has been silent past the window, treat it as gone and let the reconnect take
    // over. A closing/closed socket is always replaceable.
    const existingWs = pm.getPeerWs(req.myPeerId, groupKey);
    if (existingWs && existingWs !== ws && existingWs.readyState === WS_OPEN) {
      const idleMs = Date.now() - (existingWs.lastSeen || 0);
      if (idleMs <= PEER_TAKEOVER_STALE_MS) {
        console.error(`Rejecting handshake: peer id ${req.myPeerId} already active in network "${clientNetworkName}" (idle ${idleMs}ms)`);
        ws.close();
        return;
      }
      console.warn(`Replacing stale socket for peer id ${req.myPeerId} in network "${clientNetworkName}" (idle ${idleMs}ms)`);
      try { existingWs.close(1000, 'stale, replaced by reconnect'); } catch (_) { }
      pm.removePeer(existingWs);
    }

    ws.groupKey = groupKey;
    ws.peerId = req.myPeerId;
    pm.addPeer(req.myPeerId, ws);
    pm.updatePeerInfo(ws.groupKey, req.myPeerId, {
      peerId: req.myPeerId,
      version: 1,
      lastUpdate: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
      instId: { part1: 0, part2: 0, part3: 0, part4: 0 },
      networkLength: Number(process.env.EASYTIER_NETWORK_LENGTH || 24),
    });
    pm.setPublicServerFlag(true);
    ws.crypto = { enabled: false };

    const respBuffer = types.HandshakeRequest.encode(respPayload).finish();
    const respHeader = createHeader(MY_PEER_ID, req.myPeerId, PacketType.HandShake, respBuffer.length);
    ws.send(Buffer.concat([respHeader, Buffer.from(respBuffer)]));
    if (!ws.serverSessionId) {
      ws.serverSessionId = randomU64String();
    }
    if (ws.weAreInitiator === undefined) {
      ws.weAreInitiator = false;
    }

    setTimeout(() => {
      try {
        if (ws.readyState === WS_OPEN) {
          const pm = getPeerManager();
          pm.pushRouteUpdateTo(req.myPeerId, ws, types, { forceFull: true });
          pm.broadcastRouteUpdate(types, ws.groupKey, req.myPeerId, { forceFull: true });
        }
      } catch (e) {
        console.error(`Failed to push initial route update to ${req.myPeerId}:`, e.message);
      }
    }, 50);

  } catch (e) {
    console.error('Handshake error:', e);
    ws.close();
  }
}

export function handlePing(ws, header, payload) {
  const msg = wrapPacket(createHeader, MY_PEER_ID, header.fromPeerId, PacketType.Pong, payload, ws);
  ws.send(msg);
}

export function handleForwarding(sourceWs, header, fullMessage, types) {
  const targetPeerId = header.toPeerId;
  const pm = getPeerManager();
  const targetWs = pm.getPeerWs(targetPeerId, sourceWs && sourceWs.groupKey);

  if (targetWs && targetWs.readyState === WS_OPEN) {
    const srcGroup = sourceWs && sourceWs.groupKey;
    const dstGroup = targetWs && targetWs.groupKey;
    if (srcGroup && dstGroup && srcGroup !== dstGroup) {
      return;
    }
    try {
      targetWs.send(fullMessage);
    } catch (e) {
      console.error(`Forward to ${targetPeerId} failed: ${e.message}`);
      pm.removePeer(targetWs);
      try {
        pm.broadcastRouteUpdate(types, srcGroup);
      } catch (err) {
        console.error(`Broadcast after forward failure failed: ${err.message}`);
      }
    }
  } else {
  }
}
