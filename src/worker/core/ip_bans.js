import { AUTO_BAN_MINUTES } from './constants.js';

const KEY = 'ip-bans';
const STRIKES = 5;
const STRIKE_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED_IPS = 1000;

// Addresses whose connections keep getting closed for flooding are refused for a while. A single
// close can be an accident; STRIKES of them within the window are not. Only new connections are
// refused, so well-behaved devices behind the same address keep the ones they have.
export class IpBans {
  constructor(storage, minutes = AUTO_BAN_MINUTES) {
    this.storage = storage;
    this.banMs = minutes * 60_000;
    this.records = new Map(); // ip -> { strikes: [time], until }
  }

  async load(now = Date.now()) {
    this.records = new Map(Object.entries(await this.storage.get(KEY) || {}));
    this._purge(now);
  }

  // How much longer the address is refused; 0 if it is welcome.
  remainingMs(ip, now = Date.now()) {
    if (this.banMs <= 0) return 0;
    return Math.max(0, (this.records.get(ip)?.until || 0) - now);
  }

  // Returns true if this strike got the address banned.
  strike(ip, now = Date.now()) {
    if (!ip || this.banMs <= 0 || this.remainingMs(ip, now) > 0) return false;
    this._purge(now);
    const strikes = [...(this.records.get(ip)?.strikes || []), now];
    const banned = strikes.length >= STRIKES;
    // Re-insert, so that the oldest record is the first to go when there are too many.
    this.records.delete(ip);
    this.records.set(ip, banned ? { strikes: [], until: now + this.banMs } : { strikes, until: 0 });
    if (this.records.size > MAX_TRACKED_IPS) this.records.delete(this.records.keys().next().value);
    this._save();
    return banned;
  }

  _purge(now) {
    for (const [ip, record] of this.records) {
      record.strikes = record.strikes.filter((at) => now - at < STRIKE_WINDOW_MS);
      if (record.strikes.length === 0 && record.until <= now) this.records.delete(ip);
    }
  }

  // Strikes are rare, so each one is saved: hibernation must not wipe the slate.
  _save() {
    this.storage.put(KEY, Object.fromEntries(this.records))
      .catch((e) => console.error('saving bans failed:', e.message));
  }
}
