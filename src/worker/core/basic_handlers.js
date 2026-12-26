import { MAGIC, VERSION, MY_PEER_ID, PacketType, PEER_TAKEOVER_STALE_MS, MAX_ONLINE_PEERS, MAX_FORWARD_COUNTER, mayRelay } from './constants.js';
import { createHeader } from './packet.js';
import { wrapPacket, randomU64String } from './crypto.js';
import { isNetworkAllowed, getAllowedNetworks } from './config.js';
import { releaseSocket, saveSocketMeta } from './socket_meta.js';

const WS_OPEN = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;

// Network names end up in map keys and storage keys.
const MAX_NETWORK_NAME_BYTES = 128;
const FORWARD_COUNTER_OFFSET = 10;

// Official clients retry a closed connection every second, and each attempt counts against the
// Cloudflare quota. Refusals that a retry cannot fix are therefore left unanswered: the socket has
// no identity, so it can do nothing, and the handshake timeout closes it.
function refuse(pm, counter, reason) {
  console.error(`Refusing handshake: ${reason}`);
  pm.stats.add(counter);
}

export function handleHandshake(ws, header, payload, types, pm) {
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

    // One identity per connection; switching would leave the first one registered for good.
    if (ws.peerId) {
      console.error(`Rejecting repeated handshake from ${ws.peerId}`);
      ws.close();
      return;
    }

    const clientNetworkName = req.networkName || '';
    if (Buffer.byteLength(clientNetworkName) > MAX_NETWORK_NAME_BYTES) {
      console.error(`Rejecting handshake from ${req.myPeerId}: network name too long`);
      ws.close();
      return;
    }
    const clientDigest = req.networkSecretDigrest ? Buffer.from(req.networkSecretDigrest) : Buffer.alloc(0);
    const digestHex = clientDigest.toString('hex');
    if (!isNetworkAllowed(process.env, clientNetworkName, clientDigest)) {
      refuse(pm, 'rejectedNetwork', 'network not in NETWORK_SECRETS or wrong secret');
      return;
    }
    // With NETWORK_SECRETS the digest is already proven; first-come registration is only the fallback.
    const verified = getAllowedNetworks(process.env) !== null;
    const existingDigest = verified ? digestHex : pm.networkDigests.get(clientNetworkName);
    if (existingDigest && existingDigest !== digestHex) {
      // Never log the digests themselves: they are the network's shared authenticator.
      refuse(pm, 'rejectedNetwork', `wrong secret for network "${clientNetworkName}"`);
      return;
    }
    const groupKey = `${clientNetworkName}:${digestHex}`;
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
        pm.stats.add('rejectedPeerId');
        ws.close();
        return;
      }
      console.warn(`Replacing stale socket for peer id ${req.myPeerId} in network "${clientNetworkName}" (idle ${idleMs}ms)`);
      releaseSocket(pm, existingWs);
      try { existingWs.close(1000, 'stale, replaced by reconnect'); } catch (_) { }
    }

    if (MAX_ONLINE_PEERS > 0 && pm.listPeerIdsInGroup(groupKey).length >= MAX_ONLINE_PEERS) {
      refuse(pm, 'rejectedFull', `network "${clientNetworkName}" already has ${MAX_ONLINE_PEERS} peers`);
      return;
    }

    if (!verified) pm.networkDigests.set(clientNetworkName, digestHex);
    ws.groupKey = groupKey;
    ws.peerId = req.myPeerId;
    pm.addPeer(req.myPeerId, ws);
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
    saveSocketMeta(ws);

    setTimeout(() => {
      try {
        if (ws.readyState === WS_OPEN) {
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

export function handleForwarding(sourceWs, header, fullMessage, types, pm) {
  const groupKey = sourceWs.groupKey;
  const targetWs = pm.routeTo(groupKey, header.toPeerId);
  if (!targetWs || targetWs === sourceWs || targetWs.readyState !== WS_OPEN) return;
  if (header.forwardCounter > MAX_FORWARD_COUNTER) return;

  fullMessage.writeUInt8(Math.min(header.forwardCounter + 1, 255), FORWARD_COUNTER_OFFSET);
  try {
    targetWs.send(fullMessage);
    pm.stats.add('relayedPackets');
    pm.stats.add('relayedBytes', fullMessage.length);
    // Peers also exchange control messages through the server when they are connected directly.
    if (!mayRelay(header.packetType, true)) {
      for (const ws of [sourceWs, targetWs]) {
        ws.relayedBytes = (ws.relayedBytes || 0) + fullMessage.length;
        ws.relayedAt = Date.now();
      }
    }
  } catch (e) {
    console.error(`Forward to ${header.toPeerId} failed: ${e.message}`);
    releaseSocket(pm, targetWs);
    try {
      pm.broadcastRouteUpdate(types, groupKey);
    } catch (err) {
      console.error(`Broadcast after forward failure failed: ${err.message}`);
    }
  }
}
