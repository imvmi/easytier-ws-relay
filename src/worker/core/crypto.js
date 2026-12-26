import crypto from 'crypto';

const U64_MASK = (1n << 64n) - 1n;

function rotl64(x, b) {
  return ((x << BigInt(b)) | (x >> (64n - BigInt(b)))) & U64_MASK;
}

function readUInt64LE(buf, offset) {
  let r = 0n;
  for (let i = 0; i < 8; i++) {
    r |= BigInt(buf[offset + i]) << (8n * BigInt(i));
  }
  return r;
}

function sipRound(v) {
  v.v0 = (v.v0 + v.v1) & U64_MASK;
  v.v1 = rotl64(v.v1, 13);
  v.v1 ^= v.v0;
  v.v0 = rotl64(v.v0, 32);

  v.v2 = (v.v2 + v.v3) & U64_MASK;
  v.v3 = rotl64(v.v3, 16);
  v.v3 ^= v.v2;

  v.v0 = (v.v0 + v.v3) & U64_MASK;
  v.v3 = rotl64(v.v3, 21);
  v.v3 ^= v.v0;

  v.v2 = (v.v2 + v.v1) & U64_MASK;
  v.v1 = rotl64(v.v1, 17);
  v.v1 ^= v.v2;
  v.v2 = rotl64(v.v2, 32);
}

function sipHash13(msg, k0 = 0n, k1 = 0n) {
  const b = BigInt(msg.length) << 56n;

  const v = {
    v0: 0x736f6d6570736575n ^ k0,
    v1: 0x646f72616e646f6dn ^ k1,
    v2: 0x6c7967656e657261n ^ k0,
    v3: 0x7465646279746573n ^ k1,
  };

  const fullLen = msg.length - (msg.length % 8);
  for (let i = 0; i < fullLen; i += 8) {
    const m = readUInt64LE(msg, i);
    v.v3 ^= m;
    sipRound(v);
    v.v0 ^= m;
  }

  let m = b;
  const left = msg.length % 8;
  for (let i = 0; i < left; i++) {
    m |= BigInt(msg[fullLen + i]) << (8n * BigInt(i));
  }

  v.v3 ^= m;
  sipRound(v);
  v.v0 ^= m;

  v.v2 ^= 0xffn;
  sipRound(v);
  sipRound(v);
  sipRound(v);

  return (v.v0 ^ v.v1 ^ v.v2 ^ v.v3) & U64_MASK;
}

class DefaultHasher {
  constructor() {
    this.parts = [];
    this.total = 0;
  }

  write(buf) {
    if (!buf || buf.length === 0) return;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    this.parts.push(b);
    this.total += b.length;
  }

  finish() {
    const msg = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.total);
    return sipHash13(msg);
  }
}

function u64ToBeBytes(u64) {
  const out = Buffer.alloc(8);
  let x = u64;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export function generateDigestFromStr(str1, str2, digestLen = 32) {
  const len = Number(digestLen);
  if (!Number.isInteger(len) || len <= 0 || (len % 8) !== 0) {
    throw new Error('digest length must be multiple of 8');
  }

  const hasher = new DefaultHasher();
  hasher.write(Buffer.from(String(str1 || ''), 'utf8'));
  hasher.write(Buffer.from(String(str2 || ''), 'utf8'));

  const digest = Buffer.alloc(len);
  const shardCount = len / 8;
  for (let i = 0; i < shardCount; i++) {
    const h = u64ToBeBytes(hasher.finish());
    h.copy(digest, i * 8);
    hasher.write(digest.subarray(0, (i + 1) * 8));
  }
  return digest;
}

export function randomU64String() {
  const b = crypto.randomBytes(8);
  let x = 0n;
  for (let i = 0; i < 8; i++) {
    x = (x << 8n) | BigInt(b[i]);
  }
  return x.toString();
}

export function sha256() {
  return crypto.createHash('sha256');
}
