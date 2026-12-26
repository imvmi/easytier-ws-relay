import test from 'node:test';
import assert from 'node:assert/strict';
import { IpBans } from '../src/worker/core/ip_bans.js';
import { connect } from '../src/worker/core/refusals.js';

const MINUTE = 60_000;
const memoryStorage = () => {
  const stored = new Map();
  return { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, structuredClone(v)); } };
};

test('five strikes within the window ban an address for a while', () => {
  const bans = new IpBans(memoryStorage(), 10);
  for (let i = 0; i < 4; i++) assert.equal(bans.strike('1.1.1.1', i), false);
  assert.equal(bans.remainingMs('1.1.1.1', 4), 0);
  assert.equal(bans.strike('1.1.1.1', 5), true);
  assert.equal(bans.remainingMs('1.1.1.1', 5), 10 * MINUTE);
  assert.equal(bans.remainingMs('2.2.2.2', 5), 0);
  assert.equal(bans.strike('1.1.1.1', 6), false); // connections still open do not prolong it
  assert.equal(bans.remainingMs('1.1.1.1', 5 + 10 * MINUTE), 0);
  assert.equal(bans.strike('1.1.1.1', 6 + 10 * MINUTE), false); // starts over
});

test('strikes spread over a longer time do not ban', () => {
  const bans = new IpBans(memoryStorage(), 10);
  for (let i = 0; i < 20; i++) assert.equal(bans.strike('1.1.1.1', i * 3 * MINUTE), false);
});

test('strikes and bans survive hibernation', async () => {
  const storage = memoryStorage();
  let banned = false;
  for (let i = 0; i < 5; i++) {
    const bans = new IpBans(storage, 10);
    await bans.load(i);
    banned = bans.strike('1.1.1.1', i);
  }
  assert.equal(banned, true);
  const bans = new IpBans(storage, 10);
  await bans.load(5);
  assert.ok(bans.remainingMs('1.1.1.1', 5) > 0);
});

test('unknown addresses are never banned, and 0 minutes turns bans off', () => {
  const bans = new IpBans(memoryStorage(), 10);
  const off = new IpBans(memoryStorage(), 0);
  for (let i = 0; i < 10; i++) {
    assert.equal(bans.strike('', i), false);
    assert.equal(off.strike('1.1.1.1', i), false);
  }
});

test('a banned address no longer reaches the room, others do', async () => {
  let calls = 0;
  const room = (status) => () => ({
    fetch: async () => { calls++; return new Response('', { status, headers: { 'Retry-After': '60' } }); },
  });
  const from = (ip) => new Request('https://x/', { headers: { 'CF-Connecting-IP': ip } });
  assert.equal((await connect(from('3.3.3.3'), room(403), 0)).status, 403);
  assert.equal((await connect(from('3.3.3.3'), room(200), 0)).status, 403);
  assert.equal(calls, 1);
  assert.equal((await connect(from('4.4.4.4'), room(200), 0)).status, 200);
  // Too many connections is not a ban: the next attempt may well succeed.
  assert.equal((await connect(from('5.5.5.5'), room(429), 0)).status, 429);
  assert.equal((await connect(from('5.5.5.5'), room(200), 0)).status, 200);
});
