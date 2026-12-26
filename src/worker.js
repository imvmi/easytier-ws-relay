// Cloudflare Worker entry for EasyTier WebSocket relay backed by Durable Object
// Module syntax is required for Durable Objects.
import { RelayRoom } from './worker/relay_room';
import { getAllowedNetworks, getLocationHint, hasValidAccessToken, isAuthorizedPath, isAuthorizedStatsRequest, isStatusPageRequest } from './worker/core/config.js';
import { connect } from './worker/core/refusals.js';
import { statusPageResponse } from './worker/status_page.js';

export { RelayRoom };

function getRoom(env, searchParams) {
  const roomId = searchParams.get('room') || 'default';
  const locationHint = getLocationHint(env);
  const options = locationHint ? { locationHint } : {};
  return env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(roomId), options);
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

    if (isAuthorizedPath(pathname, env)) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 400 });
      }

      return connect(request, () => getRoom(env, searchParams));
    }

    if (isAuthorizedStatsRequest(request, env)) {
      return getRoom(env, searchParams).fetch(request);
    }

    if (isStatusPageRequest(request, env)) return statusPageResponse();

    return new Response('Not found', { status: 404 });
  },
};
