import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import { EtWsRelay } from '../src/worker/relay_room.js';
import { MAGIC, MY_PEER_ID, PacketType, ROUTE_REPEAT_MS } from '../src/worker/core/constants.js';
import { loadProtos } from '../src/worker/core/protos.js';
import { parseHeader, wrapPacket } from '../src/worker/core/packet.js';

const types = loadProtos();
const NOON = Date.UTC(2026, 0, 1, 12);
const MAX_ATTACHMENT_BYTES = 2048;

class FakeSocket {
  readyState = 1;
  sent = [];
  send(message) { this.sent.push(Buffer.from(message)); }
  close() { this.readyState = 3; }
  serializeAttachment(value) {
    this.attachment = v8.serialize(value);
    assert.ok(this.attachment.length <= MAX_ATTACHMENT_BYTES, `attachment of ${this.attachment.length} bytes`);
  }
  deserializeAttachment() { return this.attachment ? v8.deserialize(this.attachment) : null; }
}

// What outlives the object: its storage and the sockets with their attachments.
class FakeWorld {
  stored = new Map();
  sockets = [];
  statsWrites = 0;
  alarmAt = null;

  async start() {
    let ready;
    const storage = {
      get: async (key) => structuredClone(this.stored.get(key)),
      put: async (key, value) => {
        if (key === 'stats') this.statsWrites += 1;
        this.stored.set(key, structuredClone(value));
      },
      delete: async (key) => this.stored.delete(key),
      list: async ({ prefix }) => new Map([...this.stored].filter(([key]) => key.startsWith(prefix))),
      getAlarm: async () => this.alarmAt,
      setAlarm: async (at) => { this.alarmAt = at; },
    };
    this.room = new EtWsRelay({
      storage,
      getWebSockets: () => this.sockets,
      acceptWebSocket: (ws) => this.sockets.push(ws),
      blockConcurrencyWhile: (run) => { ready = run(); },
    }, {});
    await ready;
    return this.room;
  }

  // The runtime discards the object; plain fields of the sockets go with it.
  async hibernate() {
    this.sockets = this.sockets.map((old) => Object.assign(new FakeSocket(), { attachment: old.attachment, readyState: old.readyState }));
    return this.start();
  }

  async join(peerId, networkName = 'net') {
    const ws = new FakeSocket();
    await this.room.handleSession(ws, '192.0.2.1');
    const handshake = types.HandshakeRequest.encode({ magic: MAGIC, myPeerId: peerId, version: 1, networkName, networkSecretDigest: new Uint8Array(32) }).finish();
    await this.receive(ws, peerId, 0, PacketType.HandShake, handshake);
    return ws;
  }

  receive(ws, from, to, type, payload = Buffer.alloc(100)) {
    return this.room.webSocketMessage(ws, new Uint8Array(wrapPacket(from, to, type, payload)));
  }
}

async function setUp(t, network) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOON });
  const world = new FakeWorld();
  await world.start();
  const a = await world.join(1, network);
  t.mock.timers.tick(1000);
  await world.join(2, network);
  t.mock.timers.tick(1000);
  return { world, a };
}

test('counters survive hibernation without a storage write', async (t) => {
  const { world, a } = await setUp(t);
  await world.receive(a, 1, 2, PacketType.Data);
  await world.receive(a, 1, 2, PacketType.Data); // right after the first one
  t.mock.timers.tick(100);
  const writes = world.statsWrites;
  const { relayedBytes } = world.room.stats.today;
  assert.equal(relayedBytes, 232);

  for (let i = 0; i < 3; i += 1) {
    t.mock.timers.tick(12_000);
    const room = await world.hibernate();
    assert.equal(room.stats.today.relayedPackets, 2 + i);
    assert.equal(room.stats.today.relayedBytes, relayedBytes + i * 116);
    assert.equal(room.stats.history().at(-1).relayedBytes, relayedBytes + i * 116);
    assert.deepEqual(world.sockets.map((ws) => ws.relayedBytes), Array(2).fill(relayedBytes + i * 116));
    await world.receive(world.sockets[0], 1, 2, PacketType.Data);
  }
  assert.equal(world.statsWrites, writes);
});

test('no timer keeps an otherwise quiet room running', async (t) => {
  const { world, a } = await setUp(t);
  await world.receive(a, 1, MY_PEER_ID, PacketType.Ping, Buffer.alloc(4));
  assert.equal(world.room.persistTimer, null);
  assert.equal(a.deserializeAttachment().lastSeen, Date.now());
});

test('a busy room writes its counters to storage once a minute', async (t) => {
  const { world, a } = await setUp(t);
  const writes = world.statsWrites;
  for (let i = 0; i < 600; i += 1) {
    t.mock.timers.tick(1000);
    await world.receive(a, 1, 2, PacketType.Data);
  }
  assert.ok(Math.abs(world.statsWrites - writes - 10) <= 1, `${world.statsWrites - writes} writes`);
});

test('counters outlive the socket that carried them', async (t) => {
  const { world, a } = await setUp(t);
  await world.receive(a, 1, 2, PacketType.Data);
  while (world.sockets.length > 0) {
    const [ws] = world.sockets;
    t.mock.timers.tick(1000);
    ws.close();
    await world.room.webSocketClose(ws);
    const room = await world.hibernate();
    assert.equal(room.stats.today.relayedPackets, 1);
    world.sockets = world.sockets.filter((s) => s.readyState === 1);
  }
  assert.equal((await world.start()).stats.today.relayedPackets, 1); // from storage
});

test('the attachment stays small with the longest network name', async (t) => {
  const { world, a } = await setUp(t, 'n'.repeat(128));
  assert.equal(a.peerId, 1);
  const { stats } = world.room;
  for (const name of Object.keys(stats.today)) if (name !== 'day') stats.add(name, 123_456_789.5);
  t.mock.timers.tick(1000);
  await world.receive(a, 1, 2, PacketType.Data); // asserts in serializeAttachment
  assert.ok(world.sockets.some((ws) => ws.deserializeAttachment().stats));
});

test('an empty route sync is answered, but routes are only repeated once a minute', async (t) => {
  const { world, a } = await setUp(t);
  const sync = async (fields = {}) => {
    a.sent.length = 0;
    const request = types.SyncRouteInfoRequest.encode({ myPeerId: 1, mySessionId: 5, isInitiator: true, ...fields }).finish();
    await world.receive(a, 1, MY_PEER_ID, PacketType.RpcReq, types.RpcPacket.encode({
      fromPeer: 1, toPeer: MY_PEER_ID, transactionId: 7, isRequest: true, totalPieces: 1, pieceIdx: 0,
      descriptor: { domainName: 'net', protoName: 'OspfRouteRpc', serviceName: 'OspfRouteRpc', methodIndex: 1 },
      body: types.RpcRequest.encode({ request, timeoutMs: 3000 }).finish(),
    }).finish());
    return a.sent.map((message) => parseHeader(message).packetType);
  };
  assert.deepEqual(await sync(), [PacketType.RpcResp]);
  assert.deepEqual(await sync({ peerInfos: { items: [{ peerId: 1, version: 1 }] } }), [PacketType.RpcResp, PacketType.RpcReq]);
  t.mock.timers.tick(ROUTE_REPEAT_MS - 1000);
  assert.deepEqual(await sync(), [PacketType.RpcResp]);
  t.mock.timers.tick(1000);
  assert.deepEqual(await sync(), [PacketType.RpcResp, PacketType.RpcReq]);
});
