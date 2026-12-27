import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProtos } from '../src/worker/core/protos.js';
import { Latencies } from '../src/worker/core/latencies.js';
import { HEADER_SIZE, MY_PEER_ID } from '../src/worker/core/constants.js';
import { parseHeader } from '../src/worker/core/packet.js';
import { PeerManager } from '../src/worker/core/peer_manager.js';

const types = loadProtos();
const G = 'net:digest';

function setup() {
  const pm = new PeerManager();
  const sent = [];
  for (const peerId of [30, 20]) {
    pm.addPeer(peerId, { peerId, groupKey: G, domainName: 'net', readyState: 1, send: (frame) => sent.push(frame) });
  }
  const latencies = new Latencies(types, pm);
  const result = latencies.queryAll();
  assert.equal(sent.length, 1);
  const { toPeerId } = parseHeader(sent[0]);
  const packet = types.RpcPacket.decode(sent[0].subarray(HEADER_SIZE));
  return { latencies, result, toPeerId, packet };
}

const answer = types.GetGlobalPeerMapResponse.encode({ globalPeerMap: {
  20: { directPeers: { 30: { latencyMs: 50 }, [MY_PEER_ID]: { latencyMs: 9 } } },
  30: { directPeers: { 20: { latencyMs: 52 }, 40: { latencyMs: 7 } } },
} }).finish();

test('latencies come from the peer with the lowest id', async () => {
  const { latencies, result, toPeerId, packet } = setup();
  assert.equal(toPeerId, 20);
  assert.equal(packet.descriptor.domainName, 'net');
  assert.equal(latencies.handleResponse(G, 20, packet.transactionId, answer), true);
  const latencyOf = (await result).get(G);
  assert.equal(latencyOf(20, 30), 50);
  assert.equal(latencyOf(30, 20), 52);
  assert.equal(latencyOf(40, 30), 7); // measured by the other side
  assert.equal(latencyOf(20, 40), undefined);
  assert.equal(latencies.pending.size, 0);
});

test('only the peer that was asked may answer, and silence is not an error', async () => {
  const { latencies, result, packet } = setup();
  assert.equal(latencies.handleResponse(G, 30, packet.transactionId, answer), false);
  assert.equal(latencies.handleResponse('other:digest', 20, packet.transactionId, answer), false);
  assert.equal(latencies.handleResponse(G, 20, 12345, answer), false);
  assert.equal((await result).size, 0);
  assert.equal(latencies.pending.size, 0);
});
