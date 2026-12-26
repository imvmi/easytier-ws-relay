import test from 'node:test';
import assert from 'node:assert/strict';
import { Stats, toPrometheus } from '../src/worker/core/stats.js';
import { isAuthorizedStatsRequest } from '../src/worker/core/config.js';

const NOON = Date.UTC(2026, 0, 1, 12);
const NEXT_DAY = Date.UTC(2026, 0, 2);

test('relaying stops at 90% of the daily quota and resumes the next day', () => {
  const stats = new Stats(null, NOON);
  stats.add('requests', 40, NOON);
  stats.add('messages', 980, NOON); // = 49 requests
  assert.equal(stats.estimatedRequests(NOON), 89);
  assert.equal(stats.isRelayQuotaSpent(100, NOON), false);
  stats.add('requests', 1, NOON);
  assert.equal(stats.isRelayQuotaSpent(100, NOON), true);
  assert.equal(stats.isRelayQuotaSpent(0, NOON), false); // 0 = off
  assert.equal(stats.isRelayQuotaSpent(100, NEXT_DAY), false);
  stats.add('messages', 1, NEXT_DAY);
  assert.equal(stats.today.requests, 0);
});

test('counters survive a restart on the same day only', async () => {
  const stored = new Map();
  const storage = { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, structuredClone(v)); } };
  const stats = new Stats(storage, NOON);
  stats.add('messages', 5, NOON);
  await stats.save();

  const sameDay = new Stats(storage, NOON);
  await sameDay.load(NOON);
  assert.equal(sameDay.today.messages, 5);
  const nextDay = new Stats(storage, NEXT_DAY);
  await nextDay.load(NEXT_DAY);
  assert.equal(nextDay.today.messages, 0);
});

test('prometheus output', () => {
  const text = toPrometheus({ now: { onlinePeers: 2, relayBlocked: false }, today: { day: '2026-01-01', relayedBytes: 7 } });
  assert.match(text, /^easytier_relay_online_peers 2$/m);
  assert.match(text, /^easytier_relay_relay_blocked 0$/m);
  assert.match(text, /^easytier_relay_relayed_bytes_total 7$/m);
  assert.doesNotMatch(text, /day/);
});

test('stats need their own token', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'stats-token-1234567' };
  const request = (token, path = '/stats', method = 'GET') =>
    new Request(`https://x${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  assert.equal(isAuthorizedStatsRequest(request(env.STATS_TOKEN), env), true);
  assert.equal(isAuthorizedStatsRequest(request(env.ACCESS_TOKEN), env), false);
  assert.equal(isAuthorizedStatsRequest(request(), env), false);
  assert.equal(isAuthorizedStatsRequest(request(env.STATS_TOKEN, '/other'), env), false);
  assert.equal(isAuthorizedStatsRequest(request(env.STATS_TOKEN, '/stats', 'POST'), env), false);
  assert.equal(isAuthorizedStatsRequest(request(''), {}), false); // off by default
  assert.equal(isAuthorizedStatsRequest(request('short'), { STATS_TOKEN: 'short' }), false);
  const same = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'access-token-123456' };
  assert.equal(isAuthorizedStatsRequest(request(same.STATS_TOKEN), same), false);
});
