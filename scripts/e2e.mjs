// End-to-end test: official EasyTier clients talk through a local `wrangler dev`.
// Usage: node scripts/e2e.mjs [client version]   (Linux x86_64; needs curl and unzip)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { generateDigestFromStr } from '../src/worker/core/crypto.js';
import { MY_PEER_ID, PacketType } from '../src/worker/core/constants.js';
import { createHeader } from '../src/worker/core/packet.js';

const CLIENT_SHA256 = {
  '2.7.2': '5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f',
  '2.6.4': '61b659eaedba658fa66fe47d17e1426cdd77e5d02fa15fed447bb4357c09dfd6',
};
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const VERSION = process.argv[2] || '2.7.2';
const NETWORK = 'e2e-net';
const SECRET = 'e2e-secret';
const DIGEST = generateDigestFromStr(NETWORK, SECRET).toString('hex');
const ACCESS_TOKEN = crypto.randomBytes(16).toString('hex');
const STATS_TOKEN = crypto.randomBytes(16).toString('hex');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'easytier-e2e-'));
const children = [];

function start(name, command, args, options = {}) {
  const log = fs.openSync(path.join(work, `${name}.log`), 'a');
  // Own process group, so that wrangler's children stop with it.
  const child = spawn(command, args, { stdio: ['ignore', log, log], detached: true, ...options });
  child.on('error', (e) => console.error(`${name}: ${e.message}`));
  children.push(child);
  return child;
}

function stop(child, signal = 'SIGKILL') {
  try {
    process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(what, seconds, check) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last === true) return;
    } catch (e) {
      last = e.message;
    }
    await sleep(500);
  }
  throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)})`);
}

async function step(name, run) {
  const startedAt = Date.now();
  await run();
  console.log(`ok - ${name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
}

function installClient() {
  const expected = CLIENT_SHA256[VERSION];
  assert.ok(expected, `no known checksum for EasyTier ${VERSION}`);
  const zip = path.join(work, 'easytier.zip');
  const url = `https://github.com/EasyTier/EasyTier/releases/download/v${VERSION}/easytier-linux-x86_64-v${VERSION}.zip`;
  execFileSync('curl', ['-fsSL', '--retry', '3', '-o', zip, url]);
  const actual = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  assert.equal(actual, expected, 'checksum of the downloaded client');
  execFileSync('unzip', ['-qj', zip, '-d', path.join(work, 'bin')]);
  for (const bin of ['easytier-core', 'easytier-cli']) fs.chmodSync(path.join(work, 'bin', bin), 0o755);
}

const relayPort = await freePort();
const relayUrl = `ws://127.0.0.1:${relayPort}/ws/${ACCESS_TOKEN}`;

function startRelay(extraVars = {}) {
  const vars = {
    ACCESS_TOKEN,
    STATS_TOKEN,
    NETWORK_SECRETS: JSON.stringify({ [NETWORK]: `digest:${DIGEST}` }),
    ...extraVars,
  };
  return start('relay', 'npx', [
    'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(relayPort), '--inspector-port', '0',
    '--persist-to', path.join(work, 'state'),
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
}

async function startClient(name, ip, peer, { secret = SECRET, args = ['--no-listener'] } = {}) {
  const rpc = await freePort();
  const child = start(name, path.join(work, 'bin/easytier-core'), [
    '--network-name', NETWORK, '--network-secret', secret, '--hostname', name, '-i', ip,
    '--no-tun', '--disable-p2p', 'true', '--bind-device', 'false',
    '--rpc-portal', `127.0.0.1:${rpc}`, '-p', peer, ...args,
  ], { cwd: work });
  return { name, rpc, child };
}

// Host names of the other clients that this client has a route to.
function peersOf(client) {
  const out = execFileSync(path.join(work, 'bin/easytier-cli'), ['-p', `127.0.0.1:${client.rpc}`, '-o', 'json', 'peer'], {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(out).map((p) => p.hostname).filter((h) => /^node-/.test(h) && h !== client.name).sort();
}

const sees = (client, ...names) => () => {
  const peers = peersOf(client);
  return JSON.stringify(peers) === JSON.stringify(names) || peers;
};

async function stats(query = '', token = STATS_TOKEN) {
  return fetch(`http://127.0.0.1:${relayPort}/stats${query}`, { headers: { Authorization: `Bearer ${token}` } });
}

// Sends control messages until the relay hangs up; returns the close code.
function flood() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(relayUrl);
    const ping = createHeader(1, MY_PEER_ID, PacketType.Ping, 0);
    ws.onopen = () => { for (let i = 0; i < 600; i++) ws.send(ping); };
    ws.onclose = (e) => resolve(e.code);
    ws.onerror = () => reject(new Error('connection refused'));
  });
}

async function main() {
  installClient();

  const BODY = crypto.randomBytes(200_000).toString('hex');
  const web = http.createServer((_, res) => res.end(BODY));
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  const webPort = web.address().port;
  const [toA, toC, listenA] = [await freePort(), await freePort(), await freePort()];
  const fetchThrough = (port) => async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000), headers: { Connection: 'close' } });
    return (await res.text()) === BODY;
  };

  let relay = startRelay();
  const healthy = async () => (await fetch(`http://127.0.0.1:${relayPort}/healthz`)).ok;
  let a;
  let b;

  await step('relay starts', () => until('healthz', 60, healthy));

  await step('clients find each other, also behind another client', async () => {
    a = await startClient('node-a', '10.144.0.1', relayUrl, { args: ['-l', `tcp://127.0.0.1:${listenA}`,
      '-n', '192.168.66.0/24', '-n', '192.168.67.1/32', '-n', '192.168.0.0/24->192.168.12.0/24'] });
    b = await startClient('node-b', '10.144.0.2', relayUrl, {
      args: ['--no-listener',
        '--port-forward', `tcp://127.0.0.1:${toA}/10.144.0.1:${webPort}`,
        '--port-forward', `tcp://127.0.0.1:${toC}/10.144.0.3:${webPort}`],
    });
    await startClient('node-c', '10.144.0.3', `tcp://127.0.0.1:${listenA}`); // not on the relay
    await until('b sees a and c', 60, sees(b, 'node-a', 'node-c'));
  });

  await step('data passes through the relay', async () => {
    await until('b reaches a', 30, fetchThrough(toA));
    await until('b reaches c via a', 30, fetchThrough(toC));
  });

  await step('a wrong network secret is refused without a retry storm', async () => {
    const before = (await (await stats()).json()).today;
    const bad = await startClient('node-x', '10.144.0.9', relayUrl, { secret: 'wrong' });
    await until('refusal is counted', 20, async () => (await (await stats()).json()).today.rejectedNetwork > before.rejectedNetwork);
    await sleep(20_000);
    stop(bad.child);
    const after = (await (await stats()).json()).today;
    const attempts = after.rejectedNetwork - before.rejectedNetwork;
    console.log(`  ${attempts} refused attempts in about 20s`);
    assert.ok(attempts <= 10, `${attempts} attempts`);
    assert.deepEqual(peersOf(b), ['node-a', 'node-c']);
  });

  let earlier; // counters at a time that a restart must not take back
  await step('stats need their own token', async () => {
    const text = await (await stats()).text();
    const { now, today, history } = JSON.parse(text);
    earlier = { today, at: Date.now() };
    assert.equal(now.onlinePeers, 2);
    assert.equal(now.networks, 1);
    assert.equal(now.relayBlocked, false);
    assert.ok(today.relayedBytes > BODY.length, `relayedBytes ${today.relayedBytes}`);
    assert.equal(history.length, 24);
    assert.equal(Math.max(...history.map((h) => h.peakPeers)), 2);
    assert.ok(history.reduce((sum, h) => sum + h.relayedBytes, 0) >= today.relayedBytes);
    assert.doesNotMatch(text, /127\.0\.0\.1|e2e-secret/);
    assert.ok(!text.includes(ACCESS_TOKEN) && !text.includes(DIGEST));
    assert.match(await (await stats('?format=prometheus')).text(), /^easytier_relay_online_peers 2$/m);
    assert.equal((await stats('', ACCESS_TOKEN)).status, 404);
    assert.equal((await stats('', 'x')).status, 404);
  });

  await step('the device list and the counters survive hibernation', async () => {
    const before = (await (await stats()).json()).today;
    await sleep(15_000);
    const { today, networks: [{ name, devices: list }, ...others] } = await (await stats()).json();
    if (today.day === before.day) assert.ok(today.relayedBytes >= before.relayedBytes);
    assert.equal(others.length, 0);
    assert.equal(name, NETWORK);
    assert.deepEqual(list.map((d) => d.ipv4), ['10.144.0.1', '10.144.0.2', '10.144.0.3']);
    assert.deepEqual(list.map((d) => d.subnets.sort()), [['192.168.12.0/24', '192.168.66.0/24', '192.168.67.1/32'], [], []]);
    assert.deepEqual(list.map((d) => [d.name, d.via]), [['node-a', undefined], ['node-b', undefined], ['node-c', 'node-a']]);
    for (const d of list.slice(0, 2)) {
      assert.ok(d.relayedBytes > BODY.length && d.relayedAt > d.connectedAt, JSON.stringify(d));
    }
  });

  await step('the device list tells versions and latencies of direct connections', async () => {
    const devices = async () => (await (await stats()).json()).networks[0].devices;
    await until('a and c know their latency', 60, async () => {
      const [a1, , c1] = await devices();
      const latency = (d, name) => d.peers.find((p) => p.name === name).latencyMs;
      return (latency(a1, 'node-c') > 0 && latency(c1, 'node-a') > 0) || [a1.peers, c1.peers];
    });
    const list = await devices();
    for (const d of list) assert.ok(d.version.startsWith(VERSION), d.version);
    assert.deepEqual(list[1].peers, [{ name: 'node-a', direct: false }, { name: 'node-c', direct: false }]);
  });

  await step('wrong access tokens are counted, in few reports', async () => {
    const before = (await (await stats()).json()).today;
    for (let i = 0; i < 100; i += 1) {
      assert.equal((await fetch(`http://127.0.0.1:${relayPort}/ws/wrong-${i}`)).status, 404);
    }
    assert.equal((await fetch(`http://127.0.0.1:${relayPort}/rejected-tokens?count=5`, { method: 'POST' })).status, 404);
    const counted = async () => (await (await stats()).json()).today.rejectedToken - before.rejectedToken;
    await until('all are counted', 20, async () => (await counted()) === 100 || counted());
  });

  await step('the status page holds no data and only runs its own script', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/status`);
    const html = await res.text();
    assert.equal(res.status, 200);
    const [, nonce] = /script-src 'nonce-([^']+)'/.exec(res.headers.get('Content-Security-Policy'));
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.doesNotMatch(html, /__NONCE__|node-[abc]|10\.144|e2e-(net|secret)/);
    assert.ok(!html.includes(STATS_TOKEN) && !html.includes(ACCESS_TOKEN));
  });

  await step('still works after idling past hibernation', async () => {
    await sleep(25_000);
    await until('b sees a and c', 10, sees(b, 'node-a', 'node-c'));
    await until('b reaches c via a', 10, fetchThrough(toC));
  });

  await step('clients and counters recover from a relay restart', async () => {
    // Counters are saved once a minute, by the first message after that: clients send one every 11s.
    await sleep(Math.max(0, earlier.at + 80_000 - Date.now()));
    stop(relay);
    await sleep(2000);
    relay = startRelay();
    await until('healthz', 60, healthy);
    await until('b reaches a', 60, fetchThrough(toA));
    await until('b sees a and c', 60, sees(b, 'node-a', 'node-c'));
    const after = (await (await stats()).json()).today;
    if (after.day === earlier.today.day) assert.ok(after.relayedBytes > earlier.today.relayedBytes, 'relayed bytes survive');
  });

  await step('with relaying forbidden data stops, but peers stay known', async () => {
    stop(relay);
    await sleep(2000);
    relay = startRelay({ EASYTIER_BLOCK_RELAY_DATA: '1', EASYTIER_AUTO_BAN_MINUTES: '0.5' });
    await until('healthz', 60, healthy);
    await until('b sees a and c', 60, sees(b, 'node-a', 'node-c'));
    await assert.rejects(fetchThrough(toA)());
    const { now, today } = await (await stats()).json();
    assert.equal(now.relayBlocked, true);
    assert.ok(today.blockedPackets > 0);
    await sleep(15_000);
    assert.deepEqual(peersOf(b), ['node-a', 'node-c']);
  });

  await step('a flooding address is refused for a while, open connections stay', async () => {
    for (let i = 0; i < 5; i++) assert.equal(await flood(), 1008);
    assert.equal((await (await stats()).json()).today.autoBans, 1);
    // Same address as the flood, like a device behind the same router.
    const d = await startClient('node-d', '10.144.0.4', relayUrl);
    await sleep(15_000);
    assert.deepEqual(peersOf(b), ['node-a', 'node-c']);
    await until('d gets in once the ban is over', 45, sees(d, 'node-a', 'node-b', 'node-c'));
    stop(d.child);
  });

  await step('a dead client disappears, with those behind it', async () => {
    stop(a.child);
    await until('b sees nobody', 100, sees(b));
    const [{ devices, offline }] = (await (await stats()).json()).networks;
    assert.deepEqual(devices.map((d) => d.name), ['node-b']);
    assert.deepEqual(offline.map((d) => d.name).sort(), ['node-a', 'node-c', 'node-d']);
    for (const d of offline) {
      assert.ok(d.ipv4.startsWith('10.144.0.') && d.version.startsWith(VERSION), JSON.stringify(d));
      assert.ok(Date.now() - d.lastSeen < 180_000, JSON.stringify(d));
    }
  });
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  console.error(`not ok - ${e.stack}`);
} finally {
  children.forEach((child) => stop(child));
}
if (failed) {
  for (const file of fs.readdirSync(work).filter((f) => f.endsWith('.log'))) {
    const tail = fs.readFileSync(path.join(work, file), 'utf8').split('\n').slice(-40).join('\n');
    console.error(`\n--- ${file}\n${tail}`);
  }
}
await sleep(500);
fs.rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
