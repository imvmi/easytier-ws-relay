import { Buffer } from 'buffer';

// Keeps route infos in Durable Object storage. Clients only send their info once per session, so
// after hibernation this is the only place to get it from.
const PREFIX = 'info';
const SEP = '\n';
const keyOf = (groupKey, peerId) => [PREFIX, groupKey, peerId].join(SEP);

export class InfoStore {
  constructor(storage, types) {
    this.storage = storage;
    this.types = types;
    this.written = new Map(); // key -> signature of the stored value, to skip repeated writes
  }

  put(groupKey, peerId, info, source) {
    const key = keyOf(groupKey, peerId);
    const bytes = this.types.RoutePeerInfo.encode(info).finish();
    const reporters = source ? [...source.reporters] : [];
    const signature = `${Buffer.from(bytes).toString('base64')}|${reporters.join()}`;
    if (this.written.get(key) === signature) return;
    this.written.set(key, signature);
    this._run(this.storage.put(key, { bytes, reporters, updatedAt: source?.updatedAt || Date.now() }));
  }

  delete(groupKey, peerId) {
    const key = keyOf(groupKey, peerId);
    this.written.delete(key);
    this._run(this.storage.delete(key));
  }

  async restoreInto(pm) {
    for (const [key, value] of await this.storage.list({ prefix: PREFIX + SEP })) {
      try {
        // The network name is client-chosen and may contain the separator.
        const end = key.lastIndexOf(SEP);
        const groupKey = key.slice(PREFIX.length + SEP.length, end);
        const info = this.types.RoutePeerInfo.decode(value.bytes);
        if (pm.restoreInfo(groupKey, Number(key.slice(end + 1)), info, value)) continue;
      } catch (e) {
        console.error('dropping unreadable stored route info:', e.message);
      }
      this._run(this.storage.delete(key));
    }
  }

  _run(promise) {
    promise.catch((e) => console.error('route info storage failed:', e.message));
  }
}
