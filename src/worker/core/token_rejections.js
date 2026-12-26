// Counts attempts to connect with a wrong ACCESS_TOKEN. They are refused in the Worker, before any
// Durable Object is involved, and must stay cheap: if every guess were passed on to the room, an
// outsider could use up its daily quota. So each Worker instance adds them up and reports the sum,
// at first after seconds, and ever more rarely while the attempts go on.

const FIRST_WAIT_MS = 2_000; // lets a burst arrive in one report
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 600_000; // at most about 150 reports per instance and day
// Work after a response may last 30 seconds. Longer waits end with the next request instead, so
// the last few attempts can be lost when the instance is discarded first.
const MAX_SLEEP_MS = 25_000;

export class TokenRejections {
  constructor() {
    this.count = 0;
    this.reports = 0; // in a row, without a quiet period in between
    this.reportedAt = -Infinity;
    this.lastAttempt = -Infinity;
    this.wakesAt = -Infinity;
  }

  add(now) {
    if (now - this.lastAttempt > MAX_INTERVAL_MS) this.reports = 0;
    this.lastAttempt = now;
    this.count += 1;
  }

  // How long to sleep before calling take(), or null if there is nothing to do for this request.
  schedule(now) {
    if (this.count === 0 || this.wakesAt > now) return null;
    const interval = this.reports === 0 ? 0 : Math.min(MIN_INTERVAL_MS * 2 ** (this.reports - 1), MAX_INTERVAL_MS);
    const wait = Math.max(FIRST_WAIT_MS, this.reportedAt + interval - now);
    if (wait > MAX_SLEEP_MS) return null;
    this.wakesAt = now + wait;
    return wait;
  }

  take(now) {
    const { count } = this;
    this.count = 0;
    this.reports += 1;
    this.reportedAt = now;
    return count;
  }
}
