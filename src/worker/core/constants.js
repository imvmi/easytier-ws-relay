export const MAGIC = 0xd1e1a5e1;
export const VERSION = 1;
export const MY_PEER_ID = 10000001; // Server Peer ID
export const HEADER_SIZE = 16;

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
