import crypto from 'crypto';
import { generateDigestFromStr } from './crypto.js';

// Defaults live here rather than in wrangler.toml `[vars]`: a variable declared in
// wrangler.toml overwrites the dashboard value of the same name on every deploy.
const WS_PREFIX = '/ws/';
const DEFAULT_LOCATION_HINT = 'apac';

// The token is a URL path segment, so only URL-safe characters are accepted.
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,}$/;

export function hasValidAccessToken(env) {
  return ACCESS_TOKEN_PATTERN.test(env.ACCESS_TOKEN || '');
}

function safeEqual(a, b) {
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// Clients connect to /ws/<ACCESS_TOKEN>. Without a valid token configured, nobody is let in.
export function isAuthorizedPath(pathname, env) {
  if (!hasValidAccessToken(env)) return false;
  return safeEqual(pathname.replace(/\/$/, ''), WS_PREFIX + env.ACCESS_TOKEN);
}

// Only the length is checked: which characters it has, or whether it equals ACCESS_TOKEN, is up to
// the owner. Whitespace around it is not part of it, since HTTP drops that from headers anyway.
const MIN_STATS_TOKEN_LENGTH = 10;
const getStatsToken = (env) => (env.STATS_TOKEN || '').trim();
export const hasValidStatsToken = (env) => getStatsToken(env).length >= MIN_STATS_TOKEN_LENGTH;

// True for a request to the WebSocket path that carries some other token than ACCESS_TOKEN.
export function isRejectedToken(pathname, env) {
  return pathname.startsWith(WS_PREFIX) && !isAuthorizedPath(pathname, env);
}

// GET /stats with "Authorization: Bearer <STATS_TOKEN>". Headers cannot carry every character, so
// the token may also be percent-encoded, which is what the status page sends.
export function isAuthorizedStatsRequest(request, env) {
  if (request.method !== 'GET' || new URL(request.url).pathname !== '/stats') return false;
  if (!hasValidStatsToken(env)) return false;
  const authorization = request.headers.get('Authorization') || '';
  const token = getStatsToken(env);
  return [token, encodeURIComponent(token)].some((t) => safeEqual(authorization, `Bearer ${t}`));
}

// GET /status is an empty page that asks for STATS_TOKEN and then reads /stats with it.
// Off unless STATS_TOKEN is set.
export function isStatusPageRequest(request, env) {
  return request.method === 'GET' && new URL(request.url).pathname === '/status' && getStatsToken(env) !== '';
}

// NETWORK_SECRETS is a JSON object of the networks allowed in: name -> network-secret, or
// name -> "digest:<64 hex>" (npm run network-digest) so the secret itself never leaves the owner.
// Returns null when unset, and throws when malformed so that callers refuse everyone.
let networksCache = { raw: undefined, networks: null };
export function getAllowedNetworks(env) {
  const raw = (env.NETWORK_SECRETS || '').trim();
  if (!raw) return null;
  if (networksCache.raw === raw) return networksCache.networks;

  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { /* reported below, without echoing the value */ }
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : [];
  if (entries.length === 0) throw new Error('NETWORK_SECRETS must be a non-empty JSON object');
  const networks = new Map();
  for (const [name, value] of entries) {
    if (!name || typeof value !== 'string' || !value) {
      throw new Error('NETWORK_SECRETS must map network names to non-empty strings');
    }
    const digest = /^digest:([0-9a-f]{64})$/i.exec(value);
    if (!digest && value.startsWith('digest:')) throw new Error('NETWORK_SECRETS contains a malformed digest');
    networks.set(name, digest ? Buffer.from(digest[1], 'hex') : generateDigestFromStr(name, value));
  }
  networksCache = { raw, networks };
  return networks;
}

// True when the network is allowed in with this digest, or when NETWORK_SECRETS is not in use.
export function isNetworkAllowed(env, name, digest) {
  const networks = getAllowedNetworks(env);
  if (!networks) return true;
  const expected = networks.get(name);
  return !!expected && digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
}

// Returns undefined for "auto", which lets Cloudflare place the object near the first request.
export function getLocationHint(env) {
  const hint = (env.LOCATION_HINT ?? DEFAULT_LOCATION_HINT).trim();
  return hint && hint !== 'auto' ? hint : undefined;
}
