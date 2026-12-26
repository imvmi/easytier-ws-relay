import crypto from 'crypto';

// Defaults live here rather than in wrangler.toml `[vars]`: a variable declared in
// wrangler.toml overwrites the dashboard value of the same name on every deploy.
const DEFAULT_WS_PATH = 'ws';
const DEFAULT_LOCATION_HINT = 'apac';

// The token is a URL path segment, so only URL-safe characters are accepted.
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,}$/;

export function hasValidAccessToken(env) {
  return ACCESS_TOKEN_PATTERN.test(env.ACCESS_TOKEN || '');
}

function getWsPath(env) {
  const path = (env.WS_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  return '/' + (path || DEFAULT_WS_PATH);
}

// Clients connect to /<WS_PATH>/<ACCESS_TOKEN>. Without a valid token configured, nobody is let in.
export function isAuthorizedPath(pathname, env) {
  if (!hasValidAccessToken(env)) return false;
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  const expected = `${getWsPath(env)}/${env.ACCESS_TOKEN}`;
  return crypto.timingSafeEqual(digest(pathname.replace(/\/$/, '')), digest(expected));
}

// Returns undefined for "auto", which lets Cloudflare place the object near the first request.
export function getLocationHint(env) {
  const hint = (env.LOCATION_HINT ?? DEFAULT_LOCATION_HINT).trim();
  return hint && hint !== 'auto' ? hint : undefined;
}
