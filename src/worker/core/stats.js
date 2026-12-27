// Counters of one room for the current UTC day, the period of Cloudflare's free quota.
// Peak peers and relayed bytes are also kept per hour, for the chart on the status page.
// The counters only hold numbers: no network names, host names, addresses or keys.

const KEY = 'stats';
// Hibernation drops memory after 10 quiet seconds. Saving this long after the first unsaved count
// comes before that, and is far cheaper than a write per message.
const SAVE_DELAY_MS = 5_000;
// Cloudflare bills 20 incoming WebSocket messages as one Durable Object request.
const MESSAGES_PER_REQUEST = 20;
// Leave some room for control messages, which keep flowing after relaying stops.
const RELAY_STOPS_AT = 0.9;
const HOUR_MS = 3_600_000;
const HISTORY_HOURS = 24;

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

const emptyDay = (now) => ({
  day: dayOf(now),
  requests: 0, // connections, stats queries and alarms
  messages: 0,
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
    this.saveTimer = null;
    this.beforeSave = null;
    this.savedAt = 0; // when the room was last known to be active
  }

  add(name, amount = 1, now = Date.now()) {
    if (this.today.day !== dayOf(now)) this.today = emptyDay(now);
    this.today[name] += amount;
    if (name === 'relayedBytes') this._hour(now).relayedBytes += amount;
    if (this.storage && !this.saveTimer) {
      this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
    }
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

  // Not saved by itself: callers have just counted the request that woke them.
  samplePeers(count, now = Date.now()) {
    const hour = this._hour(now);
    hour.peakPeers = Math.max(hour.peakPeers, count);
  }

  // The last 24 hours including the current one, oldest first, with zeros where nothing happened.
  history(now = Date.now()) {
    const current = now - (now % HOUR_MS);
    return Array.from({ length: HISTORY_HOURS }, (_, i) => {
      const start = current - (HISTORY_HOURS - 1 - i) * HOUR_MS;
      return this.hours.find((h) => h.start === start) || { start, peakPeers: 0, relayedBytes: 0 };
    });
  }

  estimatedRequests(now = Date.now()) {
    if (this.today.day !== dayOf(now)) return 0;
    return Math.ceil(this.today.requests + this.today.messages / MESSAGES_PER_REQUEST);
  }

  isRelayQuotaSpent(dailyLimit, now = Date.now()) {
    return dailyLimit > 0 && this.estimatedRequests(now) >= dailyLimit * RELAY_STOPS_AT;
  }

  async load(now = Date.now()) {
    const { hours = [], savedAt = 0, ...saved } = (await this.storage.get(KEY)) || {};
    this.hours = hours;
    this.savedAt = savedAt;
    if (saved.day === dayOf(now)) this.today = { ...emptyDay(now), ...saved };
  }

  async save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      this.beforeSave?.();
      await this.storage.put(KEY, { ...this.today, hours: this.hours, savedAt: Date.now() });
    } catch (e) {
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
