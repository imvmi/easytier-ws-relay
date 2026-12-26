import test from 'node:test';
import assert from 'node:assert/strict';
import { Stats, toPrometheus } from '../src/worker/core/stats.js';
import { isAuthorizedDevicesRequest, isAuthorizedStatsRequest, isRejectedToken, isStatusPageRequest } from '../src/worker/core/config.js';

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
  await nextDay.load(NEXT_DAY);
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
  const stats = new Stats({ get: async () => ({ day: '2026-01-01', messages: 7 }) }, NOON);
  await stats.load(NOON);
  assert.equal(stats.today.messages, 7);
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
  assert.equal(isAuthorizedStatsRequest(request('short'), { STATS_TOKEN: 'short' }), false);
  const same = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'access-token-123456' };
  assert.equal(isAuthorizedStatsRequest(request(same.STATS_TOKEN), same), false);
});

test('the status page is off unless a valid stats token is set', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'stats-token-1234567' };
  const request = (path, method = 'GET') => new Request(`https://x${path}`, { method });
  assert.equal(isStatusPageRequest(request('/status'), env), true);
  assert.equal(isStatusPageRequest(request('/status?room=a'), env), true);
  assert.equal(isStatusPageRequest(request('/status', 'POST'), env), false);
  assert.equal(isStatusPageRequest(request('/'), env), false);
  assert.equal(isStatusPageRequest(request('/status'), { ACCESS_TOKEN: env.ACCESS_TOKEN }), false);
  assert.equal(isStatusPageRequest(request('/status'), { ...env, STATS_TOKEN: env.ACCESS_TOKEN }), false);
});

test('the device list needs a token that is used for nothing else', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456', STATS_TOKEN: 'stats-token-1234567', DEVICES_TOKEN: 'devices-token-12345' };
  const allowed = (token, e = env, path = '/devices', method = 'GET') =>
    isAuthorizedDevicesRequest(new Request(`https://x${path}`, { method, headers: { Authorization: `Bearer ${token}` } }), e);
  assert.equal(allowed(env.DEVICES_TOKEN), true);
  assert.equal(allowed(env.STATS_TOKEN), false);
  assert.equal(allowed(env.ACCESS_TOKEN), false);
  assert.equal(allowed(env.DEVICES_TOKEN, env, '/stats'), false);
  assert.equal(allowed(env.DEVICES_TOKEN, env, '/devices', 'POST'), false);
  assert.equal(allowed('', { ...env, DEVICES_TOKEN: undefined }), false); // off by default
  assert.equal(allowed('undefined', { ...env, DEVICES_TOKEN: undefined }), false);
  assert.equal(allowed(env.STATS_TOKEN, { ...env, DEVICES_TOKEN: env.STATS_TOKEN }), false);
  assert.equal(allowed(env.ACCESS_TOKEN, { ...env, DEVICES_TOKEN: env.ACCESS_TOKEN }), false);
});

test('only wrong tokens on the WebSocket path count as such', () => {
  const env = { ACCESS_TOKEN: 'access-token-123456' };
  assert.equal(isRejectedToken('/ws/guess', env), true);
  assert.equal(isRejectedToken('/ws/access-token-123456', env), false);
  assert.equal(isRejectedToken('/ws/access-token-123456/', env), false);
  assert.equal(isRejectedToken('/wp-login.php', env), false);
  assert.equal(isRejectedToken('/guess/x', { ...env, WS_PATH: 'x' }), false);
});
