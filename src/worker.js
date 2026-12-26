// Cloudflare Worker entry for EasyTier WebSocket relay backed by Durable Object
// Module syntax is required for Durable Objects.
import { EtWsRelay } from './worker/relay_room';
import {
  getAllowedNetworks, getLocationHint, hasValidAccessToken, isAuthorizedPath, isAuthorizedStatsRequest,
  hasValidStatsToken, isRejectedToken, isStatusPageRequest,
} from './worker/core/config.js';
import { TokenRejections } from './worker/core/token_rejections.js';
import { connect } from './worker/core/refusals.js';
import { statusPageResponse } from './worker/status_page.js';

export { EtWsRelay };

const tokenRejections = new TokenRejections();

function getRoom(env, searchParams) {
  const roomId = searchParams.get('room') || 'default';
  const locationHint = getLocationHint(env);
  const options = locationHint ? { locationHint } : {};
  return env.ET_WS_RELAY.get(env.ET_WS_RELAY.idFromName(roomId), options);
}

// Always to the default room: the room name of a refused request is not to be trusted.
function reportTokenRejections(env, ctx) {
  const wait = tokenRejections.schedule(Date.now());
  if (wait === null) return;
  ctx.waitUntil((async () => {
    await new Promise((resolve) => setTimeout(resolve, wait));
    const count = tokenRejections.take(Date.now());
    if (count === 0) return;
    await getRoom(env, new URLSearchParams()).fetch(`https://room/rejected-tokens?count=${count}`, { method: 'POST' });
  })().catch((e) => console.error('reporting wrong access tokens failed:', e.message)));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    if (!hasValidAccessToken(env)) {
      return new Response('ACCESS_TOKEN is missing or invalid: set it to 16+ characters of A-Z a-z 0-9 - _', { status: 503 });
    }

    try {
      getAllowedNetworks(env);
    } catch (e) {
      return new Response(e.message, { status: 503 });
    }

    if (pathname === '/healthz') {
      return new Response('ok', { status: 200 });
    }

    if (isRejectedToken(pathname, env)) tokenRejections.add(Date.now());
    reportTokenRejections(env, ctx);

    if (isAuthorizedPath(pathname, env)) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 400 });
      }

      return connect(request, () => getRoom(env, searchParams));
    }

    if (isAuthorizedStatsRequest(request, env)) {
      return getRoom(env, searchParams).fetch(request);
    }

    if (isStatusPageRequest(request, env)) {
      if (!hasValidStatsToken(env)) return new Response('STATS_TOKEN is too short: set it to 10+ characters', { status: 503 });
      return statusPageResponse();
    }

    return new Response('Not found', { status: 404 });
  },
};
