import { Buffer } from 'buffer';
import { decodeRouteInfo, encodeRouteInfo } from './route_info.js';

// Keeps what clients reported in Durable Object storage. They report it once per session, so after
// hibernation this is the only place to get it from.
const INFO = 'info';
const LINKS = 'links';
const SEP = '\n';
const keyOf = (kind, groupKey, peerId) => [kind, groupKey, peerId].join(SEP);

export class InfoStore {
  constructor(storage, types) {
    this.storage = storage;
    this.types = types;
    this.written = new Map(); // key -> bytes last written, to skip repeated writes
  }

  putInfo(groupKey, peerId, info) {
    const key = keyOf(INFO, groupKey, peerId);
    const bytes = Buffer.from(encodeRouteInfo(this.types, info));
    if (this.written.get(key)?.equals(bytes)) return;
    this.written.set(key, bytes);
    this._run(this.storage.put(key, { bytes: new Uint8Array(bytes), updatedAt: info.updatedAt }));
  }

  deleteInfo(groupKey, peerId) {
    this._delete(keyOf(INFO, groupKey, peerId));
  }

  putLinks(groupKey, peerId, links) {
    this._run(this.storage.put(keyOf(LINKS, groupKey, peerId), links));
  }

  deleteLinks(groupKey, peerId) {
    this._delete(keyOf(LINKS, groupKey, peerId));
  }

  // lastActive: when the room was last known to run.
  async restoreInto(pm, lastActive = Date.now()) {
    // Links first: they decide which infos still matter.
    await this._restore(LINKS, (groupKey, peerId, links) => pm.restoreLinks(groupKey, peerId, links));
    await this._restore(INFO, (groupKey, peerId, { bytes, updatedAt }) => (
      pm.restoreInfo(groupKey, peerId, decodeRouteInfo(this.types, bytes), updatedAt, lastActive)));
  }

  // restore() returns false if the entry is obsolete.
  async _restore(kind, restore) {
    for (const [key, value] of await this.storage.list({ prefix: kind + SEP })) {
      try {
        // The network name is client-chosen and may contain the separator.
        const end = key.lastIndexOf(SEP);
        if (restore(key.slice(kind.length + SEP.length, end), Number(key.slice(end + 1)), value)) continue;
      } catch (e) {
        console.error(`dropping unreadable stored ${kind}:`, e.message);
      }
      this._delete(key);
    }
  }

  _delete(key) {
    this.written.delete(key);
    this._run(this.storage.delete(key));
  }

  _run(promise) {
    promise.catch((e) => console.error('route storage failed:', e.message));
  }
}
