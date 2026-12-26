import { Buffer } from 'buffer';
import { MAX_MESSAGE_BYTES } from './constants.js';

// Official clients split an RPC into pieces of about 1300 bytes. Pieces are collected per socket,
// with hard limits so that unfinished transactions cannot be used to exhaust memory.
export const PIECE_TTL_MS = 10_000;
export const MAX_PIECES = 1024;
export const MAX_PENDING = 32;

function drop(pending, key) {
  const entry = pending.get(key);
  if (!entry) return;
  pending.bytes -= entry.bytes;
  pending.delete(key);
}

export function purgeStalePieces(ws, now = Date.now()) {
  const pending = ws.rpcPieces;
  if (!pending) return;
  for (const [key, entry] of pending) {
    if (now - entry.updatedAt > PIECE_TTL_MS) drop(pending, key);
  }
}

// Returns the complete packet, or null while pieces are missing or when the piece is rejected.
export function mergeRpcPieces(ws, packet, now = Date.now()) {
  const total = packet.totalPieces || 0;
  const idx = packet.pieceIdx || 0;
  if (total <= 1) return packet;
  if (total > MAX_PIECES || idx >= total) {
    console.warn(`[rpc] drop invalid piece ${idx}/${total}`);
    return null;
  }

  if (!ws.rpcPieces) {
    ws.rpcPieces = new Map();
    ws.rpcPieces.bytes = 0;
  }
  const pending = ws.rpcPieces;
  purgeStalePieces(ws, now);

  const key = `${packet.isRequest ? 'q' : 'r'}:${packet.transactionId}`;
  let entry = pending.get(key);
  if (entry && entry.pieces.length !== total) {
    drop(pending, key);
    entry = undefined;
  }
  if (!entry) {
    if (pending.size >= MAX_PENDING) drop(pending, pending.keys().next().value);
    entry = { pieces: new Array(total).fill(null), received: 0, bytes: 0, first: null, updatedAt: now };
    pending.set(key, entry);
  }
  entry.updatedAt = now;
  if (entry.pieces[idx]) return null;

  // Copy: the decoded body is a view that would keep the whole frame alive.
  const body = Buffer.from(packet.body || []);
  if (pending.bytes + body.length > MAX_MESSAGE_BYTES) {
    console.warn(`[rpc] drop transaction: pending pieces exceed ${MAX_MESSAGE_BYTES} bytes`);
    drop(pending, key);
    return null;
  }
  entry.pieces[idx] = body;
  entry.received += 1;
  entry.bytes += body.length;
  pending.bytes += body.length;
  if (idx === 0) entry.first = packet;
  if (entry.received < total) return null;

  drop(pending, key);
  const merged = entry.first;
  merged.body = Buffer.concat(entry.pieces);
  merged.totalPieces = 1;
  merged.pieceIdx = 0;
  return merged;
}
