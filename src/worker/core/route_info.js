import { Buffer } from 'buffer';
import protobuf from 'protobufjs/minimal.js';

// A RoutePeerInfo is relayed as the exact bytes its owner sent. Re-encoding would silently drop
// every field that this repository's .proto does not know, such as those of newer clients.

// Far above a real info (a node with 120 subnets needs about 3 KB).
const MAX_ROUTE_INFO_BYTES = 64 * 1024;
const PEER_INFOS_FIELD = 4; // SyncRouteInfoRequest.peer_infos
const ITEMS_FIELD = 1; // RoutePeerInfos.items
const LENGTH_DELIMITED = 2;

function* fieldsOf(bytes, field) {
  const reader = protobuf.Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag >>> 3 === field && (tag & 7) === LENGTH_DELIMITED) yield reader.bytes();
    else reader.skipType(tag & 7);
  }
}

export function decodeRouteInfo(types, bytes) {
  const info = types.RoutePeerInfo.decode(bytes);
  info.raw = Buffer.from(bytes); // copy: the input is a view of a whole frame
  return info;
}

export function encodeRouteInfo(types, info) {
  return info.raw || types.RoutePeerInfo.encode(info).finish();
}

export function readRouteInfos(types, syncRequestBytes) {
  const infos = [];
  for (const peerInfos of fieldsOf(syncRequestBytes, PEER_INFOS_FIELD)) {
    for (const item of fieldsOf(peerInfos, ITEMS_FIELD)) {
      if (item.length > MAX_ROUTE_INFO_BYTES) {
        console.warn(`drop oversized route info len=${item.length}`);
        continue;
      }
      infos.push(decodeRouteInfo(types, item));
    }
  }
  return infos;
}

// Encodes a SyncRouteInfoRequest whose peer infos are already encoded.
export function encodeSyncRequest(types, request, encodedInfos) {
  const head = types.SyncRouteInfoRequest.encode(request).finish();
  if (encodedInfos.length === 0) return head;
  const items = protobuf.Writer.create();
  for (const bytes of encodedInfos) items.uint32((ITEMS_FIELD << 3) | LENGTH_DELIMITED).bytes(bytes);
  const field = protobuf.Writer.create()
    .uint32((PEER_INFOS_FIELD << 3) | LENGTH_DELIMITED).bytes(items.finish()).finish();
  return Buffer.concat([head, field]);
}
