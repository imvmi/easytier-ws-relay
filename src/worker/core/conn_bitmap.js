import { Buffer } from 'buffer';

// RouteConnBitmap: an N x N bit matrix (row-major, least significant bit first) where bit
// (row, col) means that peer `row` is connected to peer `col`. Every row has a version.

// A full mesh of 128 peers. Bounds the memory that one client's report can take.
const MAX_EDGES = 16 * 1024;

// Returns Map(peerId -> { version, neighbors }) for `self` and all peers that it reaches without
// passing through `server`, or null if the bitmap is unusable.
export function decodeConnBitmap({ peerIds, bitmap }, self, server, maxPeers) {
  const n = peerIds.length;
  if (n > maxPeers + 1 || bitmap.length * 8 < n * n) {
    console.warn(`ignore conn bitmap from ${self}: ${n} peers, ${bitmap.length} bytes`);
    return null;
  }
  const rowOf = new Map(peerIds.map((p, i) => [p.peerId, i]));
  const links = new Map();
  let edges = 0;
  const queue = [self];
  while (queue.length > 0) {
    const pid = queue.pop();
    const row = rowOf.get(pid);
    if (links.has(pid) || pid === server || row === undefined) continue;
    const neighbors = new Set();
    for (let col = 0; col < n; col++) {
      const bit = row * n + col;
      if (col === row || !(bitmap[bit >> 3] & (1 << (bit & 7)))) continue;
      if (++edges > MAX_EDGES) {
        console.warn(`ignore conn bitmap from ${self}: too many connections`);
        return null;
      }
      neighbors.add(peerIds[col].peerId);
      queue.push(peerIds[col].peerId);
    }
    links.set(pid, { version: peerIds[row].version, neighbors });
  }
  return links.has(self) ? links : null;
}

// linksOf(peerId) -> { version, neighbors }
export function encodeConnBitmap(peerIds, linksOf) {
  const n = peerIds.length;
  const bitmap = Buffer.alloc(Math.ceil((n * n) / 8));
  const indexOf = new Map(peerIds.map((pid, i) => [pid, i]));
  const setBit = (row, col) => {
    const bit = row * n + col;
    bitmap[bit >> 3] |= 1 << (bit & 7);
  };
  const peerIdVersions = peerIds.map((peerId, row) => {
    const { version, neighbors } = linksOf(peerId);
    setBit(row, row);
    for (const pid of neighbors) {
      const col = indexOf.get(pid);
      if (col !== undefined) setBit(row, col);
    }
    return { peerId, version };
  });
  return { peerIdVersions, bitmap };
}
