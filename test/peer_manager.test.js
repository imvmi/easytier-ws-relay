import test from 'node:test';
import assert from 'node:assert/strict';
import { PeerManager } from '../src/worker/core/peer_manager.js';
import { encodeConnBitmap } from '../src/worker/core/conn_bitmap.js';
import { MY_PEER_ID, ROUTE_INFO_TTL_MS, ROUTE_INFO_UNREACHABLE_MS } from '../src/worker/core/constants.js';

const G = 'net:digest';
const connect = (pm, peerId) => {
  const ws = { peerId, groupKey: G };
  pm.addPeer(peerId, ws);
  pm.updatePeerInfo(G, peerId, { peerId });
  return ws;
};
const known = (pm) => [...pm._getPeerInfosMap(G, true).keys()].sort();

test('closing a replaced socket keeps its successor registered', () => {
  const pm = new PeerManager();
  const old = connect(pm, 1);
  const next = connect(pm, 1);
  assert.equal(pm.removePeer(old), false);
  assert.equal(pm.getPeerWs(1, G), next);
  assert.equal(pm.removePeer(next), true);
  assert.equal(pm.getPeerWs(1, G), undefined);
});

// Peer `self` reports connections given as { peerId: [neighbors] }.
const report = (pm, self, rows, version = 1) => {
  const ids = [...new Set([...Object.keys(rows).map(Number), ...Object.values(rows).flat()])];
  const { peerIdVersions, bitmap } = encodeConnBitmap(ids, (pid) => ({ version, neighbors: rows[pid] || [] }));
  return pm.updateLinks(G, self, { peerIds: peerIdVersions, bitmap });
};

test('peers behind another one are reached through it, not through those who only heard of them', () => {
  const pm = new PeerManager();
  const a = connect(pm, 1);
  const b = connect(pm, 2);
  const S = MY_PEER_ID;
  // 1 leads to 9 and 9 leads to 10. Peer 2 knows this too, but only through the server.
  const rows = { 1: [S, 9], 9: [1, 10], 10: [9], [S]: [1, 2], 2: [S] };
  assert.equal(report(pm, 2, rows), true);
  assert.equal(report(pm, 1, rows), true);
  assert.equal(report(pm, 1, rows), false);
  for (const pid of [9, 10]) pm.updatePeerInfo(G, pid, { peerId: pid });

  assert.equal(pm.routeTo(G, 10), a);
  assert.equal(pm.isBehind(G, 10, 1), true);
  assert.equal(pm.isBehind(G, 10, 2), false);
  assert.equal(pm.isBehind(G, 2, 1), false); // connected peers cannot be claimed
  assert.equal(pm.routeTo(G, 2), b);
  assert.equal(pm.routeTo(G, 8), undefined);

  pm.removePeer(a);
  assert.deepEqual(known(pm), [2]);
  assert.equal(pm.routeTo(G, 10), undefined);
});

test('infos expire sooner once nobody leads to their peer', () => {
  const pm = new PeerManager();
  connect(pm, 1);
  report(pm, 1, { 1: [9], 9: [1] });
  pm.updatePeerInfo(G, 9, { peerId: 9 });
  const later = Date.now() + ROUTE_INFO_UNREACHABLE_MS + 1000;
  assert.equal(pm.expireInfos(G, later), false);
  report(pm, 1, { 1: [] });
  assert.equal(pm.expireInfos(G), false);
  assert.equal(pm.expireInfos(G, later), true);
  assert.deepEqual(known(pm), [1]);

  report(pm, 1, { 1: [9], 9: [1] });
  pm.updatePeerInfo(G, 9, { peerId: 9 });
  assert.equal(pm.expireInfos(G, Date.now() + ROUTE_INFO_TTL_MS + 1000), true);
});

test('unusable connection reports are ignored', () => {
  const pm = new PeerManager();
  connect(pm, 1);
  const peerIds = [{ peerId: 1, version: 1 }, { peerId: 2, version: 1 }, { peerId: 3, version: 1 }];
  assert.equal(pm.updateLinks(G, 1, { peerIds, bitmap: Buffer.alloc(1) }), false); // truncated
  assert.equal(pm.updateLinks(G, 1, { peerIds: peerIds.slice(1), bitmap: Buffer.alloc(1) }), false); // not about itself
  const mesh = Array.from({ length: 200 }, (_, i) => ({ peerId: i + 1, version: 1 }));
  assert.equal(pm.updateLinks(G, 1, { peerIds: mesh, bitmap: Buffer.alloc(5000, 0xff) }), false); // too dense
});

test('state survives a restart only for peers that are still reachable', () => {
  const pm = new PeerManager();
  pm.restorePeer({ peerId: 1, groupKey: G, domainName: 'net' });
  assert.equal(pm.networkDigests.get('net'), 'digest');
  const links = new Map([[1, { version: 1, neighbors: new Set([4]) }], [4, { version: 1, neighbors: new Set([1]) }]]);
  assert.equal(pm.restoreLinks(G, 1, links), true);
  assert.equal(pm.restoreLinks(G, 7, links), false);
  assert.equal(pm.restoreInfo(G, 1, { peerId: 1 }, 1), true);
  assert.equal(pm.restoreInfo(G, 4, { peerId: 4 }, 1), true);
  assert.equal(pm.restoreInfo(G, 2, { peerId: 2 }, 1), false);
  assert.deepEqual(known(pm), [1, 4]);
});

test('the device list tells direct connections, relayed data and devices behind others', () => {
  const pm = new PeerManager();
  const S = MY_PEER_ID;
  const sockets = [1, 2, 3].map((pid) => connect(pm, pid));
  sockets.forEach((ws, i) => {
    pm.updatePeerInfo(G, i + 1, { peerId: i + 1, version: 2, hostname: `dev-${i + 1}`, easytierVersion: '2.6.4-abc', ipv4Addr: { addr: 0xc0a80a01 + i }, udpNatType: [3, 6, 99][i], proxyCidrs: [['192.168.66.0/24', '10.0.0.1'], [], undefined][i] });
    ws.connectedAt = 100 + i;
  });
  sockets[2].relayedBytes = 50;
  sockets[2].relayedAt = 7;
  report(pm, 1, { 1: [S, 2, 9], 2: [S, 1], 9: [1] });
  report(pm, 2, { 2: [S, 1], 1: [S, 2, 9], 9: [1] });
  report(pm, 3, { 3: [S] });
  pm.updatePeerInfo(G, 9, { peerId: 9, hostname: 'dev-9' });

  const latencies = new Map([[G, (a, b) => (a + b === 3 ? 50 : undefined)]]);
  const direct = (name, latencyMs = undefined) => ({ name, direct: true, latencyMs });
  const indirect = (name) => ({ name, direct: false });
  assert.deepEqual(pm.listDevices(latencies), [{ name: 'net', offline: [], devices: [
    { name: 'dev-1', ipv4: '192.168.10.1', version: '2.6.4-abc', subnets: ['192.168.66.0/24', '10.0.0.1/32'], natType: 'FullCone', directPeers: 2, peers: [indirect('dev-3'), direct('dev-2', 50), direct('dev-9')], connectedAt: 100, relayedBytes: 0, relayedAt: 0 },
    { name: 'dev-2', ipv4: '192.168.10.2', version: '2.6.4-abc', subnets: [], natType: 'Symmetric', directPeers: 1, peers: [indirect('dev-3'), indirect('dev-9'), direct('dev-1', 50)], connectedAt: 101, relayedBytes: 0, relayedAt: 0 },
    { name: 'dev-3', ipv4: '192.168.10.3', version: '2.6.4-abc', subnets: [], natType: 'Unknown', directPeers: 0, peers: [indirect('dev-1'), indirect('dev-2'), indirect('dev-9')], connectedAt: 102, relayedBytes: 50, relayedAt: 7 },
    { name: 'dev-9', ipv4: '', version: '', subnets: [], natType: 'Unknown', directPeers: 1, peers: [indirect('dev-2'), indirect('dev-3'), direct('dev-1')], via: 'dev-1' },
  ] }]);
});
