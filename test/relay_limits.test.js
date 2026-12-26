import test from 'node:test';
import assert from 'node:assert/strict';
import { allowControlMessage } from '../src/worker/core/rate_limit.js';
import { mayRelay, PacketType } from '../src/worker/core/constants.js';

test('control messages: burst, then a steady rate', () => {
  const ws = {};
  for (let i = 0; i < 50; i++) assert.equal(allowControlMessage(ws, 0, 5), true);
  assert.equal(allowControlMessage(ws, 0, 5), false);
  assert.equal(allowControlMessage(ws, 1000, 5), true);
  assert.equal(allowControlMessage({ controlBucket: { tokens: 0, at: 0 } }, 0, 0), true); // 0 = off
});

test('blocking relay data keeps only peer-to-peer control messages', () => {
  for (const type of Object.values(PacketType)) assert.equal(mayRelay(type, false), true);
  assert.deepEqual(Object.values(PacketType).filter((t) => mayRelay(t, true)),
    [PacketType.Ping, PacketType.Pong, PacketType.RpcReq, PacketType.RpcResp]);
  assert.equal(mayRelay(99, true), false);
});
