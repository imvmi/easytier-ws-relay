import { MY_PEER_ID, PacketType } from './constants.js';
import { wrapPacket } from './packet.js';

// Clients measure the latency of their direct connections and report it to the client with the
// lowest peer id, never to a public server like this one. So the room has to ask that client.
const ANSWER_TIMEOUT_MS = 1500;
const GET_GLOBAL_PEER_MAP = 2; // method index

export class Latencies {
  constructor(types, peerManager) {
    this.types = types;
    this.peerManager = peerManager;
    this.pending = new Map(); // transaction id -> { groupKey, peerId, resolve }
    this.lastId = 0;
  }

  // Resolves to Map(groupKey -> (peerId, peerId) => ms or undefined). Networks that do not answer
  // in time are missing.
  async queryAll() {
    const answers = await Promise.all(this.peerManager.listGroups().map(async (groupKey) => [groupKey, await this._query(groupKey)]));
    return new Map(answers.filter(([, answer]) => answer));
  }

  _query(groupKey) {
    const peerId = Math.min(...this.peerManager.listReachable(groupKey));
    const ws = this.peerManager.routeTo(groupKey, peerId);
    if (!ws) return null;
    this.lastId += 1;
    const id = this.lastId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(null), ANSWER_TIMEOUT_MS);
      const done = (answer) => {
        clearTimeout(timer);
        this.pending.delete(String(id));
        resolve(answer);
      };
      this.pending.set(String(id), { groupKey, peerId, resolve: done });
      try {
        ws.send(wrapPacket(MY_PEER_ID, peerId, PacketType.RpcReq, this._request(id, peerId, ws.domainName)));
      } catch (e) {
        done(null);
      }
    });
  }

  _request(transactionId, toPeer, domainName) {
    const { types } = this;
    const request = types.GetGlobalPeerMapRequest.encode({ digest: 0 }).finish(); // 0 = send everything
    return types.RpcPacket.encode({
      fromPeer: MY_PEER_ID,
      toPeer,
      transactionId,
      descriptor: { domainName, protoName: 'PeerCenterRpc', serviceName: 'PeerCenterRpc', methodIndex: GET_GLOBAL_PEER_MAP },
      body: types.RpcRequest.encode({ request, timeoutMs: ANSWER_TIMEOUT_MS }).finish(),
      isRequest: true,
      totalPieces: 1,
      pieceIdx: 0,
      traceId: 0,
      compressionInfo: { algo: 1, acceptedAlgo: 1 },
    }).finish();
  }

  // Returns true if the response belongs to a query. Only the client that was asked may answer it.
  handleResponse(groupKey, fromPeerId, transactionId, response) {
    const query = this.pending.get(String(transactionId));
    if (!query || query.groupKey !== groupKey || query.peerId !== fromPeerId) return false;
    let map;
    try {
      map = this.types.GetGlobalPeerMapResponse.decode(response).globalPeerMap;
    } catch (e) {
      console.warn('unreadable latencies:', e.message);
      query.resolve(null);
      return true;
    }
    const measuredBy = (a, b) => {
      const ms = map[a]?.directPeers?.[b]?.latencyMs;
      return ms > 0 ? ms : undefined;
    };
    query.resolve((a, b) => measuredBy(a, b) ?? measuredBy(b, a));
    return true;
  }
}
