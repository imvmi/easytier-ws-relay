export const MAGIC = 0xd1e1a5e1;
export const VERSION = 1;
export const MY_PEER_ID = 10000001; // Server Peer ID
export const HEADER_SIZE = 16;

// Resource limits to bound memory/CPU per connection and per room (a Durable Object is a
// single-threaded isolate; one client must not be able to OOM or block the whole room).
// Overridable via env (process.env is populated from Workers vars).
export const MAX_MESSAGE_BYTES = Number(process.env.EASYTIER_MAX_MESSAGE_BYTES || 1024 * 1024);        // inbound WS frame cap (1 MiB)
export const MAX_PEERS_PER_GROUP = Number(process.env.EASYTIER_MAX_PEERS_PER_GROUP || 1024);           // route-table size cap per network

export const PacketType = {
  Invalid: 0,
  Data: 1,
  HandShake: 2,
  RoutePacket: 3, // deprecated
  Ping: 4,
  Pong: 5,
  TaRpc: 6, // deprecated
  Route: 7, // deprecated
  RpcReq: 8,
  RpcResp: 9,
  ForeignNetworkPacket: 10,
  KcpSrc: 11,
  KcpDst: 12,
};

// How long an existing socket for a peer id may be silent before a reconnecting client is
// allowed to take that id over. A live peer sends keepalive/traffic well within this window,
// so it is never displaced (idle official clients were seen silent for up to 11s); but when a
// client drops without a close handshake its socket can
// linger "open" on the server for ~50s, and this lets the real peer reconnect after the window
// instead of being rejected as a hijacker the whole time. Overridable via env.
export const PEER_TAKEOVER_STALE_MS = Number(process.env.EASYTIER_PEER_TAKEOVER_STALE_MS || 15000);

// Liveness. A client that drops without a close handshake leaves a socket that looks open
// forever, so the room itself has to notice. Any inbound frame counts as activity.
export const HANDSHAKE_TIMEOUT_MS = Number(process.env.EASYTIER_HANDSHAKE_TIMEOUT_MS || 15_000); // no handshake -> close
export const PING_IDLE_MS = Number(process.env.EASYTIER_PING_IDLE_MS || 30_000);                 // silent this long -> server pings
export const PEER_IDLE_TIMEOUT_MS = Number(process.env.EASYTIER_PEER_IDLE_TIMEOUT_MS || 60_000); // still silent -> drop

// Infos of peers that are not connected here expire after this long without a refresh (official
// clients re-announce at least hourly), or soon after no connected peer leads to them any more.
export const ROUTE_INFO_TTL_MS = 3_660_000;
export const ROUTE_INFO_UNREACHABLE_MS = 60_000;

// Admission limits per room; 0 turns a limit off. Data relayed between peers is not rate limited.
const limit = (value, fallback) => {
  const n = Number(value === undefined || value === '' ? fallback : value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
export const MAX_CONNS_PER_IP = limit(process.env.EASYTIER_MAX_CONNS_PER_IP, 32);
export const MAX_ONLINE_PEERS = limit(process.env.EASYTIER_MAX_ONLINE_PEERS, 128); // per network
export const MAX_CONTROL_MSGS_PER_SEC = limit(process.env.EASYTIER_MAX_CONTROL_MSGS_PER_SEC, 50); // per connection

// How long an address is refused after repeatedly exceeding the control message rate.
export const AUTO_BAN_MINUTES = limit(process.env.EASYTIER_AUTO_BAN_MINUTES, 10);
export const BANNED_STATUS = 403; // how the room tells the entry Worker about a ban

// Ask clients to relay through this server only as a last resort. On unless set to 0.
export const AVOID_RELAY = process.env.EASYTIER_DISABLE_RELAY !== '0';

// Refuse to relay anything but the control messages that peers need to connect directly.
export const BLOCK_RELAY_DATA = process.env.EASYTIER_BLOCK_RELAY_DATA === '1';
const RELAYED_CONTROL_TYPES = new Set([PacketType.Ping, PacketType.Pong, PacketType.RpcReq, PacketType.RpcResp]);
export const mayRelay = (packetType, blockData) => !blockData || RELAYED_CONTROL_TYPES.has(packetType);

// Durable Object requests per UTC day; relaying data stops at 90% of it, so that the control
// messages needed for direct connections survive. The default is Cloudflare's free quota.
export const DAILY_REQUEST_LIMIT = limit(process.env.EASYTIER_DAILY_REQUEST_LIMIT, 100_000);

export const MAX_FORWARD_COUNTER = 7; // same hop limit as official nodes
