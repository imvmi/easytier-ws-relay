import test from 'node:test';
import assert from 'node:assert/strict';
import protobuf from 'protobufjs/minimal.js';
import { readRouteInfos, encodeRouteInfo, encodeSyncRequest } from '../src/worker/core/route_info.js';
import root from '../src/worker/core/protos_generated.js';

const types = root.peer_rpc;

test('fields unknown to our .proto survive being relayed', () => {
  const known = types.RoutePeerInfo.encode({ peerId: 7, version: 3, hostname: 'n7' }).finish();
  const unknown = protobuf.Writer.create().uint32((99 << 3) | 2).string('future').finish();
  const raw = Buffer.concat([known, unknown]);

  const request = encodeSyncRequest(types, { myPeerId: 1, mySessionId: 5 }, [raw, known]);
  const infos = readRouteInfos(types, request);
  assert.deepEqual(infos.map((i) => i.hostname), ['n7', 'n7']);
  assert.deepEqual(Buffer.from(encodeRouteInfo(types, infos[0])), raw);

  const decoded = types.SyncRouteInfoRequest.decode(request);
  assert.equal(decoded.myPeerId, 1);
  assert.equal(decoded.peerInfos.items.length, 2);
});
