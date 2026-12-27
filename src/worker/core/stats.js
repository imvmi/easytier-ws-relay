// Counters of one room for the current UTC day.
// Peak peers and relayed bytes are also kept per hour, for the chart on the status page.
// The counters only hold numbers: no network names, host names, addresses or keys.

const KEY = 'stats';
// Storage writes are limited per day, so there is one a minute at most while the room is in use.
// In between, a snapshot in a socket attachment carries the counters across hibernation; only
// something that also closes the sockets, such as a deployment, loses that last minute.
const SAVE_INTERVAL_MS = 60_000;
const HOUR_MS = 3_600_000;
const HISTORY_HOURS = 24;

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

const emptyDay = (now) => ({
  day: dayOf(now),
  relayedPackets: 0,
  relayedBytes: 0,
  blockedPackets: 0,
  spoofedPackets: 0,
  rejectedToken: 0, // only counted in the default room
  rejectedNetwork: 0,
  rejectedPeerId: 0,
  rateLimited: 0,
  autoBans: 0,
});

export class Stats {
  constructor(storage = null, now = Date.now()) {
    this.storage = storage;
    this.today = emptyDay(now);
    this.hours = []; // oldest first, only hours in which something happened
    this.seq = 0; // grows with every change, also across restarts: the highest one is the latest
    this.savedSeq = 0; // the one in storage
    this.savedAt = 0;
    this.lastActive = 0; // when the room was last known to run, before this start
  }

  // Starts a new day when due.
  touch(now = Date.now()) {
    if (this.today.day === dayOf(now)) return;
    this.today = emptyDay(now);
    this.seq += 1;
  }

  add(name, amount = 1, now = Date.now()) {
    this.touch(now);
    this.today[name] += amount;
    this.seq += 1;
    if (name === 'relayedBytes') this._hour(now).relayedBytes += amount;
  }

  _hour(now) {
    const start = now - (now % HOUR_MS);
    let current = this.hours.at(-1);
    if (current?.start !== start) {
      current = { start, peakPeers: 0, relayedBytes: 0 };
      this.hours = [...this.hours, current].slice(-HISTORY_HOURS);
    }
    return current;
  }

  samplePeers(count, now = Date.now()) {
    const hour = this._hour(now);
    if (count <= hour.peakPeers) return;
    hour.peakPeers = count;
    this.seq += 1;
  }

  // The last 24 hours including the current one, oldest first, with zeros where nothing happened.
  history(now = Date.now()) {
    const current = now - (now % HOUR_MS);
    return Array.from({ length: HISTORY_HOURS }, (_, i) => {
      const start = current - (HISTORY_HOURS - 1 - i) * HOUR_MS;
      return this.hours.find((h) => h.start === start) || { start, peakPeers: 0, relayedBytes: 0 };
    });
  }

  // What changed since the last save at most. Small enough for a socket attachment (2 KB): the room
  // saves every minute while in use, so no more than two hours can have changed.
  snapshot(now = Date.now()) {
    return { seq: this.seq, at: now, today: this.today, hours: this.hours.slice(-2) };
  }

  // snapshots: those found in socket attachments. The latest one wins if it is newer than storage.
  async load(snapshots = [], now = Date.now()) {
    const { hours = [], savedAt = 0, seq = 0, ...saved } = (await this.storage.get(KEY)) || {};
    this.savedAt = savedAt;
    this.savedSeq = seq;
    const latest = snapshots.reduce((a, b) => (b.seq > a.seq ? b : a), { seq, at: savedAt, today: saved, hours: [] });
    this.seq = latest.seq;
    this.lastActive = Math.max(savedAt, ...snapshots.map((s) => s.at));
    this.hours = [...hours.filter((h) => !latest.hours.some((l) => l.start === h.start)), ...latest.hours].slice(-HISTORY_HOURS);
    if (latest.today.day === dayOf(now)) this.today = { ...emptyDay(now), ...latest.today };
  }

  isSaveDue(now = Date.now()) {
    return now - this.savedAt >= SAVE_INTERVAL_MS;
  }

  async save(now = Date.now()) {
    this.savedAt = now;
    this.savedSeq = this.seq;
    try {
      await this.storage.put(KEY, { ...this.today, hours: this.hours, savedAt: now, seq: this.seq });
    } catch (e) {
      this.savedSeq = -1; // storage is behind; tried again when the next save is due
      console.error('saving stats failed:', e.message);
    }
  }
}

const snakeCase = (name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// Prometheus text format. Daily counters drop to 0 at midnight UTC, which Prometheus treats as a
// counter reset.
export function toPrometheus({ now: gauges, today }) {
  const lines = [];
  const emit = (name, type, value) => {
    lines.push(`# TYPE easytier_relay_${name} ${type}`, `easytier_relay_${name} ${Number(value)}`);
  };
  for (const [name, value] of Object.entries(gauges)) emit(snakeCase(name), 'gauge', value);
  for (const [name, value] of Object.entries(today)) {
    if (typeof value === 'number') emit(`${snakeCase(name)}_total`, 'counter', value);
  }
  return `${lines.join('\n')}\n`;
}
