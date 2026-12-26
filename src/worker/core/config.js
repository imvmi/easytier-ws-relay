import crypto from 'crypto';
import { generateDigestFromStr } from './crypto.js';

// Defaults live here rather than in wrangler.toml `[vars]`: a variable declared in
// wrangler.toml overwrites the dashboard value of the same name on every deploy.
const DEFAULT_WS_PATH = 'ws';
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

function getWsPath(env) {
  const path = (env.WS_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  return '/' + (path || DEFAULT_WS_PATH);
}

// Clients connect to /<WS_PATH>/<ACCESS_TOKEN>. Without a valid token configured, nobody is let in.
export function isAuthorizedPath(pathname, env) {
  if (!hasValidAccessToken(env)) return false;
  return safeEqual(pathname.replace(/\/$/, ''), `${getWsPath(env)}/${env.ACCESS_TOKEN}`);
}

// Off unless set, and it must differ from ACCESS_TOKEN: a monitoring system has no business holding
// the key to the network.
function hasValidStatsToken(env) {
  const token = env.STATS_TOKEN || '';
  return ACCESS_TOKEN_PATTERN.test(token) && token !== env.ACCESS_TOKEN;
}

// True for a request to the WebSocket path that carries some other token than ACCESS_TOKEN.
export function isRejectedToken(pathname, env) {
  return pathname.startsWith(`${getWsPath(env)}/`) && !isAuthorizedPath(pathname, env);
}

// The device list names devices, so it has a token of its own and is off unless that is set.
export function hasValidDevicesToken(env) {
  const token = env.DEVICES_TOKEN || '';
  return ACCESS_TOKEN_PATTERN.test(token) && token !== env.ACCESS_TOKEN && token !== env.STATS_TOKEN;
}

// GET /devices with "Authorization: Bearer <DEVICES_TOKEN>".
export function isAuthorizedDevicesRequest(request, env) {
  if (request.method !== 'GET' || new URL(request.url).pathname !== '/devices') return false;
  if (!hasValidDevicesToken(env)) return false;
  return safeEqual(request.headers.get('Authorization') || '', `Bearer ${env.DEVICES_TOKEN}`);
}

// GET /stats with "Authorization: Bearer <STATS_TOKEN>".
export function isAuthorizedStatsRequest(request, env) {
  if (request.method !== 'GET' || new URL(request.url).pathname !== '/stats') return false;
  if (!hasValidStatsToken(env)) return false;
  return safeEqual(request.headers.get('Authorization') || '', `Bearer ${env.STATS_TOKEN}`);
}

// GET /status is an empty page that asks for STATS_TOKEN and then reads /stats with it.
export function isStatusPageRequest(request, env) {
  return request.method === 'GET' && new URL(request.url).pathname === '/status' && hasValidStatsToken(env);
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
