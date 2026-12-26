export const MAGIC = 0xd1e1a5e1;
export const VERSION = 1;
export const MY_PEER_ID = 10000001; // Server Peer ID
export const HEADER_SIZE = 16;

// Resource limits to bound memory/CPU per connection and per room (a Durable Object is a
// single-threaded isolate; one client must not be able to OOM or block the whole room).
// Overridable via env (process.env is populated from Workers vars).
export const MAX_MESSAGE_BYTES = Number(process.env.EASYTIER_MAX_MESSAGE_BYTES || 1024 * 1024);        // inbound WS frame cap (1 MiB)
export const MAX_DECOMPRESSED_BYTES = Number(process.env.EASYTIER_MAX_RPC_BYTES || 4 * 1024 * 1024);   // gunzip output cap (4 MiB)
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
// so it is never displaced; but when a client drops without a close handshake its socket can
// linger "open" on the server for ~50s, and this lets the real peer reconnect after the window
// instead of being rejected as a hijacker the whole time. Overridable via env.
export const PEER_TAKEOVER_STALE_MS = Number(process.env.EASYTIER_PEER_TAKEOVER_STALE_MS || 10000);
