import test from 'node:test';
import assert from 'node:assert/strict';
import { PeerManager } from '../src/worker/core/peer_manager.js';
import { ROUTE_INFO_TTL_MS } from '../src/worker/core/constants.js';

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

test('a reported route disappears with its last reporter', () => {
  const pm = new PeerManager();
  const a = connect(pm, 1);
  const b = connect(pm, 2);
  connect(pm, 3);
  pm.updatePeerInfo(G, 9, { peerId: 9 }, 1);
  pm.updatePeerInfo(G, 9, { peerId: 9 }, 2);
  pm.removePeer(a);
  assert.deepEqual(known(pm), [2, 3, 9]);
  pm.removePeer(b);
  assert.deepEqual(known(pm), [3]);
});

test('reported routes expire, connected peers do not', () => {
  const pm = new PeerManager();
  connect(pm, 1);
  pm.updatePeerInfo(G, 9, { peerId: 9 }, 1);
  assert.equal(pm.expireReportedInfos(G), false);
  assert.equal(pm.expireReportedInfos(G, Date.now() + ROUTE_INFO_TTL_MS + 1000), true);
  assert.deepEqual(known(pm), [1]);
});

test('routes survive a restart only while someone connected vouches for them', () => {
  const pm = new PeerManager();
  pm.restorePeer({ peerId: 1, groupKey: G, domainName: 'net' });
  assert.equal(pm.networkDigests.get('net'), 'digest');
  assert.equal(pm.restoreInfo(G, 1, { peerId: 1 }, { reporters: [] }), true);
  assert.equal(pm.restoreInfo(G, 2, { peerId: 2 }, { reporters: [] }), false);
  assert.equal(pm.restoreInfo(G, 3, { peerId: 3 }, { reporters: [7] }), false);
  assert.equal(pm.restoreInfo(G, 4, { peerId: 4 }, { reporters: [1, 7], updatedAt: 1 }), true);
  assert.deepEqual(known(pm), [1, 4]);
});
