const KEY = 'offline-devices';
const KEEP_MS = 7 * 24 * 3_600_000;
const MAX_DEVICES = 50;

// Remembers devices for a while after they went offline. A device is known by its network and host
// name, because its peer id changes when EasyTier restarts. The record of a device that comes back
// is left alone, which saves a write: callers skip those that are online.
export class OfflineDevices {
  constructor(storage = null) {
    this.storage = storage;
    this.records = []; // oldest first: { network, name, ipv4, version, lastSeen }
    this.saving = false;
  }

  async load() {
    this.records = (await this.storage.get(KEY)) || [];
  }

  add(record, now = Date.now()) {
    if (!record.name) return;
    this.records = [...this.records.filter((r) => r.network !== record.network || r.name !== record.name), record]
      .filter((r) => now - r.lastSeen < KEEP_MS)
      .sort((a, b) => a.lastSeen - b.lastSeen)
      .slice(-MAX_DEVICES);
    this._save();
  }

  // Latest first. isOnline(network, name) tells which ones are back.
  list(isOnline, now = Date.now()) {
    return this.records.filter((r) => now - r.lastSeen < KEEP_MS && !isOnline(r.network, r.name)).toReversed();
  }

  // Devices often leave together; they are written together.
  _save() {
    if (!this.storage || this.saving) return;
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      this.storage.put(KEY, this.records).catch((e) => console.error('saving offline devices failed:', e.message));
    });
  }
}
