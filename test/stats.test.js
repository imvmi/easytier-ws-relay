import test from 'node:test';
import assert from 'node:assert/strict';
import { Stats, toPrometheus } from '../src/worker/core/stats.js';
import { isAuthorizedStatsRequest, isRejectedToken, isStatusPageRequest } from '../src/worker/core/config.js';

const NOON = Date.UTC(2026, 0, 1, 12);
const NEXT_DAY = Date.UTC(2026, 0, 2);

test('a new day starts with zeros, even if nothing is counted', () => {
  const stats = new Stats(null, NOON);
  stats.add('blockedPackets', 5, NOON);
  stats.touch(NOON);
  assert.equal(stats.today.blockedPackets, 5);
  stats.touch(NEXT_DAY);
  assert.equal(stats.today.day, '2026-01-02');
  assert.equal(stats.today.blockedPackets, 0);
});

test('the latest of storage and snapshots wins', async () => {
  const HOUR = 3_600_000;
  let stored;
  const storage = { get: async () => stored, put: async (_, v) => { stored = structuredClone(v); } };
  const stats = new Stats(storage, NOON);
  stats.add('relayedBytes', 1, NOON - 1);
  stats.add('relayedBytes', 2, NOON);
  const older = structuredClone(stats.snapshot(NOON));
  await stats.save(NOON);
  stats.add('relayedBytes', 4, NOON + 1);
  stats.add('relayedBytes', 8, NOON + HOUR);
  const newer = structuredClone(stats.snapshot(NOON + HOUR));

  const restored = async (snapshots) => {
    const next = new Stats(storage, NOON + HOUR);
    await next.load(snapshots, NOON + HOUR);
    return [next.today.relayedBytes, next.hours.map((h) => h.relayedBytes), next.lastActive];
  };
  assert.deepEqual(await restored([]), [3, [1, 2], NOON]);
  assert.deepEqual(await restored([older]), [3, [1, 2], NOON]);
  assert.deepEqual(await restored([older, newer]), [15, [1, 6, 8], NOON + HOUR]);
});

test('counters survive a restart on the same day only', async () => {
  const stored = new Map();
  const storage = { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, structuredClone(v)); } };
  const stats = new Stats(storage, NOON);
  stats.add('blockedPackets', 5, NOON);
  await stats.save();

  const sameDay = new Stats(storage, NOON);
  await sameDay.load([], NOON);
  assert.equal(sameDay.today.blockedPackets, 5);
  const nextDay = new Stats(storage, NEXT_DAY);
  await nextDay.load([], NEXT_DAY);
  assert.equal(nextDay.today.blockedPackets, 0);
});

test('hourly history covers 24 hours and survives restarts and midnight', async () => {
  const HOUR = 3_600_000;
  const stored = new Map();
  const storage = { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, structuredClone(v)); } };
  const stats = new Stats(storage, NOON);
  stats.samplePeers(3, NOON);
  stats.samplePeers(1, NOON + 1);
  stats.add('relayedBytes', 10, NOON + 2);
  stats.add('relayedBytes', 5, NOON + HOUR);
  await stats.save();

  const nextDay = new Stats(storage, NEXT_DAY);
  await nextDay.load([], NEXT_DAY);
  assert.equal(nextDay.today.relayedBytes, 0);
  assert.equal(nextDay.today.hours, undefined);
  const history = nextDay.history(NEXT_DAY + 1);
  assert.equal(history.length, 24);
  assert.equal(history.at(-1).start, NEXT_DAY);
  assert.deepEqual(history.filter((h) => h.peakPeers || h.relayedBytes), [
    { start: NOON, peakPeers: 3, relayedBytes: 10 },
    { start: NOON + HOUR, peakPeers: 0, relayedBytes: 5 },
  ]);
  for (let i = 0; i < 30; i += 1) nextDay.samplePeers(1, NEXT_DAY + i * HOUR);
  assert.equal(nextDay.hours.length, 24);
});

test('counters saved before hourly history existed still load', async () => {
  const stats = new Stats({ get: async () => ({ day: '2026-01-01', blockedPackets: 7 }) }, NOON);
  await stats.load([], NOON);
  assert.equal(stats.today.blockedPackets, 7);
  assert.equal(stats.history(NOON).length, 24);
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
  assert.equal(isAuthorizedStatsRequest(request('123456789'), { STATS_TOKEN: '123456789' }), false); // too short
});

test('any stats token of 10+ characters works, percent-encoded if need be', () => {
  const allowed = (authorization, token) => isAuthorizedStatsRequest(
    new Request('https://x/stats', { headers: { Authorization: `Bearer ${authorization}` } }),
    { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: token },
  );
  for (const token of ['1234567890', 'access-token-123456', 'a b/c+d%20&"e', '我的监控密钥一二三四🔑']) {
    assert.equal(allowed(encodeURIComponent(token), token), true, token);
    assert.equal(allowed(encodeURIComponent(`${token}x`), token), false, token);
  }
  assert.equal(allowed('a b/c+d%20&"e', 'a b/c+d%20&"e'), true);
  assert.equal(allowed('1234567890', ' 1234567890\n'), true);
  assert.equal(allowed('', '          '), false);
});

test('the status page is off unless a stats token is set', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'stats-token-1234567' };
  const request = (path, method = 'GET') => new Request(`https://x${path}`, { method });
  assert.equal(isStatusPageRequest(request('/status'), env), true);
  assert.equal(isStatusPageRequest(request('/status?room=a'), env), true);
  assert.equal(isStatusPageRequest(request('/status', 'POST'), env), false);
  assert.equal(isStatusPageRequest(request('/'), env), false);
  assert.equal(isStatusPageRequest(request('/status'), { ACCESS_TOKEN: env.ACCESS_TOKEN }), false);
  assert.equal(isStatusPageRequest(request('/status'), { ...env, STATS_TOKEN: ' ' }), false);
});

test('only wrong tokens on the WebSocket path count as such', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456' };
  assert.equal(isRejectedToken('/ws/guess', env), true);
  assert.equal(isRejectedToken('/ws/access-token-123456', env), false);
  assert.equal(isRejectedToken('/ws/access-token-123456/', env), false);
  assert.equal(isRejectedToken('/wp-login.php', env), false);
});
