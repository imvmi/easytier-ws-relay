import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { OfflineDevices } from '../src/worker/core/offline_devices.js';
import { PeerManager } from '../src/worker/core/peer_manager.js';

const DAY = 24 * 3_600_000;
const NOW = Date.UTC(2026, 0, 10);
const nobody = () => false;
const device = (name, lastSeen, network = 'net') => ({ network, name, ipv4: '', version: '', lastSeen });
const names = (offline, now = NOW, isOnline = nobody) => offline.list(isOnline, now).map((r) => r.name);

test('offline devices are kept for 7 days, latest first, once per network and name', () => {
  const offline = new OfflineDevices();
  offline.add(device('a', NOW - 6 * DAY), NOW);
  offline.add(device('b', NOW - DAY), NOW);
  offline.add(device('b', NOW), NOW);
  offline.add(device('b', NOW - 2 * DAY, 'other'), NOW);
  offline.add(device('', NOW), NOW);
  assert.deepEqual(names(offline), ['b', 'b', 'a']);
  assert.deepEqual(names(offline, NOW, (network, name) => network === 'net' && name === 'b'), ['b', 'a']);
  assert.deepEqual(names(offline, NOW + DAY), ['b', 'b']);
});

test('the oldest offline devices make room beyond 50', () => {
  const offline = new OfflineDevices();
  for (let i = 0; i < 60; i += 1) offline.add(device(`d${i}`, NOW + i), NOW + i);
  const kept = names(offline, NOW + 60);
  assert.equal(kept.length, 50);
  assert.deepEqual([kept[0], kept.at(-1)], ['d59', 'd10']);
});

test('devices leaving together are saved in one write and load again', async () => {
  const puts = [];
  const offline = new OfflineDevices({ put: async (key, value) => puts.push(value) });
  offline.add(device('a', NOW), NOW);
  offline.add(device('b', NOW), NOW);
  await nextTurn();
  assert.equal(puts.length, 1);
  const restored = new OfflineDevices({ get: async () => puts[0] });
  await restored.load();
  assert.deepEqual(names(restored).sort(), ['a', 'b']);
});

test('a device moves to the offline list when it leaves and back when it returns', () => {
  const pm = new PeerManager();
  const connect = (peerId) => {
    const ws = { peerId, groupKey: 'net:digest', lastSeen: Date.now() - 1000 };
    pm.addPeer(peerId, ws);
    pm.updatePeerInfo('net:digest', peerId, { peerId, hostname: 'nas', ipv4Addr: { addr: 0x0a000001 }, easytierVersion: '2.6.4-abc' });
    return ws;
  };
  const ws = connect(1);
  pm.removePeer(ws);
  assert.deepEqual(pm.listDevices(), [{ name: 'net', devices: [], offline: [
    { name: 'nas', ipv4: '10.0.0.1', version: '2.6.4-abc', lastSeen: ws.lastSeen },
  ] }]);
  connect(2); // EasyTier restarted: new id, same name
  const [{ devices, offline }] = pm.listDevices();
  assert.deepEqual([devices.length, offline.length], [1, 0]);
});

test('a device that left while the room was not running is offline since then', () => {
  const pm = new PeerManager();
  const lastActive = Date.now() - 5000;
  assert.equal(pm.restoreInfo('net:digest', 1, { peerId: 1, hostname: 'nas' }, 1, lastActive), false);
  assert.equal(pm.listDevices()[0].offline[0].lastSeen, lastActive);
});
