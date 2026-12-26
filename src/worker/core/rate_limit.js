import { MAX_CONTROL_MSGS_PER_SEC } from './constants.js';

// Joining a large network causes a burst of control messages, so allow several seconds' worth.
const BURST_SECONDS = 10;

// Token bucket per socket. Returns false once the socket exceeds its budget.
export function allowControlMessage(ws, now = Date.now(), perSecond = MAX_CONTROL_MSGS_PER_SEC) {
  if (perSecond <= 0) return true;
  const capacity = perSecond * BURST_SECONDS;
  const bucket = ws.controlBucket || (ws.controlBucket = { tokens: capacity, at: now });
  bucket.tokens = Math.min(capacity, bucket.tokens + ((now - bucket.at) / 1000) * perSecond);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}
