import test from 'node:test';
import assert from 'node:assert/strict';
import Long from 'long';
import { loadProtos } from '../src/worker/core/protos.js';
import { handleRpcReq } from '../src/worker/core/rpc_handler.js';
import { HEADER_SIZE } from '../src/worker/core/constants.js';
import { PeerManager } from '../src/worker/core/peer_manager.js';

const types = loadProtos();
const TRANSACTION_ID = Long.fromString('-8070450532247928833'); // clients use all 64 bits

// Calls a PeerCenterRpc method the way an official client does and returns the inner response.
function call(pm, ws, methodIndex, request) {
  const sent = [];
  ws.send = (frame) => sent.push(frame);
  const payload = types.RpcPacket.encode({
    fromPeer: ws.peerId,
    transactionId: TRANSACTION_ID,
    descriptor: { domainName: 'net', protoName: 'PeerCenterRpc', serviceName: 'PeerCenterRpc', methodIndex },
    body: types.RpcRequest.encode({ request }).finish(),
    isRequest: true,
    totalPieces: 1,
  }).finish();
  handleRpcReq(ws, { fromPeerId: ws.peerId }, payload, types, pm);
  assert.equal(sent.length, 1);
  const packet = types.RpcPacket.decode(sent[0].subarray(HEADER_SIZE));
  assert.equal(packet.compressionInfo.algo, 1);
  assert.equal(String(packet.transactionId), String(TRANSACTION_ID));
  return types.RpcResponse.decode(packet.body).response;
}

test('peer center: method indexes start at 1 and reports are filed under the real sender', () => {
  const pm = new PeerManager();
  const ws = { peerId: 1, groupKey: 'net:d', readyState: 1 };
  pm.addPeer(1, ws);
  const directPeers = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [800 + i, { latencyMs: i }]));
  call(pm, ws, 1, types.ReportPeersRequest.encode({ myPeerId: 999, peerInfos: { directPeers } }).finish());

  const first = types.GetGlobalPeerMapResponse.decode(call(pm, ws, 2, types.GetGlobalPeerMapRequest.encode({ digest: 0 }).finish()));
  assert.deepEqual(Object.keys(first.globalPeerMap), ['1']);
  assert.equal(first.globalPeerMap[1].directPeers[805].latencyMs, 5);

  const again = types.GetGlobalPeerMapResponse.decode(call(pm, ws, 2, types.GetGlobalPeerMapRequest.encode({ digest: first.digest }).finish()));
  assert.deepEqual(Object.keys(again.globalPeerMap), []); // unchanged
});
