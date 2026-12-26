import { BANNED_STATUS } from './constants.js';

// Runs in the entry Worker, in front of the Durable Object, whose requests are the scarce quota.

// Clients retry as soon as they are refused, so let them wait for the answer.
const ANSWER_DELAY_MS = 10_000;
const MAX_CACHED_IPS = 1000;

const bannedUntil = new Map(); // ip -> time; per isolate, the room holds the authoritative list

function answerLater(status, retryAfter, delayMs) {
  return new Promise((resolve) => {
    setTimeout(() => resolve(new Response('Refused', { status, headers: { 'Retry-After': String(retryAfter) } })), delayMs);
  });
}

// Connects to the room unless it is known to have banned this address.
export async function connect(request, getRoom, delayMs = ANSWER_DELAY_MS) {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const now = Date.now();
  const until = bannedUntil.get(ip) || 0;
  if (until > now) return answerLater(BANNED_STATUS, Math.ceil((until - now) / 1000), delayMs);
  bannedUntil.delete(ip);

  const response = await getRoom().fetch(request);
  if (response.status !== BANNED_STATUS && response.status !== 429) return response;
  const retryAfter = Number(response.headers.get('Retry-After'));
  if (response.status === BANNED_STATUS && ip) {
    bannedUntil.set(ip, now + retryAfter * 1000);
    if (bannedUntil.size > MAX_CACHED_IPS) bannedUntil.delete(bannedUntil.keys().next().value);
  }
  return answerLater(response.status, retryAfter, delayMs);
}
