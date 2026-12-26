import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeRpcPieces, MAX_PENDING, MAX_PIECES, PIECE_TTL_MS } from '../src/worker/core/rpc_merger.js';
import { MAX_MESSAGE_BYTES } from '../src/worker/core/constants.js';

const piece = (pieceIdx, totalPieces, body, transactionId = 1) =>
  ({ pieceIdx, totalPieces, body: Buffer.from(body), transactionId, isRequest: true, descriptor: pieceIdx === 0 ? 'd' : null });

test('unsplit packets pass through', () => {
  const p = piece(0, 1, 'x');
  assert.equal(mergeRpcPieces({}, p), p);
});

test('pieces merge in index order, whatever the arrival order', () => {
  const ws = {};
  assert.equal(mergeRpcPieces(ws, piece(2, 3, 'c')), null);
  assert.equal(mergeRpcPieces(ws, piece(0, 3, 'a')), null);
  assert.equal(mergeRpcPieces(ws, piece(0, 3, 'a')), null); // duplicate
  const merged = mergeRpcPieces(ws, piece(1, 3, 'b'));
  assert.equal(merged.body.toString(), 'abc');
  assert.equal(merged.descriptor, 'd');
  assert.equal(ws.rpcPieces.size, 0);
  assert.equal(ws.rpcPieces.bytes, 0);
});

test('invalid, expired and excess pieces are dropped', () => {
  const ws = {};
  assert.equal(mergeRpcPieces(ws, piece(0, MAX_PIECES + 1, 'a')), null);
  assert.equal(mergeRpcPieces(ws, piece(5, 3, 'a')), null);
  assert.equal(ws.rpcPieces, undefined);

  mergeRpcPieces(ws, piece(0, 2, 'a'), 0);
  assert.equal(mergeRpcPieces(ws, piece(1, 2, 'b'), PIECE_TTL_MS + 1), null);

  for (let i = 0; i < MAX_PENDING * 2; i++) mergeRpcPieces(ws, piece(0, 2, 'a', 100 + i));
  assert.equal(ws.rpcPieces.size, MAX_PENDING);
});

test('pending bytes are bounded per socket', () => {
  const ws = {};
  const half = Buffer.alloc(MAX_MESSAGE_BYTES / 2 + 1);
  mergeRpcPieces(ws, piece(0, 3, half, 1));
  mergeRpcPieces(ws, piece(0, 3, half, 2));
  assert.equal(ws.rpcPieces.size, 1);
  assert.ok(ws.rpcPieces.bytes <= MAX_MESSAGE_BYTES);
});
