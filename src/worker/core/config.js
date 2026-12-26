// Defaults live here rather than in wrangler.toml `[vars]`: a variable declared in
// wrangler.toml overwrites the dashboard value of the same name on every deploy.
const DEFAULT_WS_PATH = 'ws';
const DEFAULT_LOCATION_HINT = 'apac';

export function getWsPath(env) {
  const path = (env.WS_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  return '/' + (path || DEFAULT_WS_PATH);
}

// Returns undefined for "auto", which lets Cloudflare place the object near the first request.
export function getLocationHint(env) {
  const hint = (env.LOCATION_HINT ?? DEFAULT_LOCATION_HINT).trim();
  return hint && hint !== 'auto' ? hint : undefined;
}
