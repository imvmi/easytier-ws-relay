import Long from 'long';
import protobuf from 'protobufjs/minimal.js';
import root from './protos_generated.js';

// 64-bit fields such as session and transaction ids need Long to keep their exact value.
protobuf.util.Long = Long;
protobuf.configure();

const { common, peer_rpc: peerRpc } = root;

const types = {
  HandshakeRequest: peerRpc.HandshakeRequest,
  RpcPacket: common.RpcPacket,
  RpcRequest: common.RpcRequest,
  RpcResponse: common.RpcResponse,
  SyncRouteInfoRequest: peerRpc.SyncRouteInfoRequest,
  SyncRouteInfoResponse: peerRpc.SyncRouteInfoResponse,
  RoutePeerInfo: peerRpc.RoutePeerInfo,
  ReportPeersRequest: peerRpc.ReportPeersRequest,
  ReportPeersResponse: peerRpc.ReportPeersResponse,
  GetGlobalPeerMapRequest: peerRpc.GetGlobalPeerMapRequest,
  GetGlobalPeerMapResponse: peerRpc.GetGlobalPeerMapResponse,
};

export function loadProtos() {
  return types;
}
