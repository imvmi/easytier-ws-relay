// Per-socket state that must survive Durable Object hibernation lives in the socket attachment.
export function saveSocketMeta(ws) {
  ws.metaDirty = false;
  ws.serializeAttachment?.({
    peerId: ws.peerId,
    clientIp: ws.clientIp,
    groupKey: ws.groupKey,
    domainName: ws.domainName,
    serverSessionId: ws.serverSessionId,
    connectedAt: ws.connectedAt,
    lastSeen: ws.lastSeen,
    pingedAt: ws.pingedAt,
    weAreInitiator: ws.weAreInitiator,
    relayedBytes: ws.relayedBytes,
    relayedAt: ws.relayedAt,
    pushedAt: ws.pushedAt,
    stats: ws.stats, // see Stats.snapshot()
  });
}

// Unregister a socket and clear its identity, so neither a late close event nor a restore after
// hibernation can bring the peer back. Returns true if the socket held a registered peer.
export function releaseSocket(pm, ws) {
  const removed = pm.removePeer(ws);
  ws.peerId = null;
  saveSocketMeta(ws);
  return removed;
}
