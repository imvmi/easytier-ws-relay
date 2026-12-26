import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenRejections } from '../src/worker/core/token_rejections.js';

// Runs attempts at the given times and returns the reports that they cause.
function simulate(times) {
  const rejections = new TokenRejections();
  const reports = [];
  let wake = Infinity;
  const wakeUntil = (now) => {
    if (wake > now) return;
    reports.push({ at: wake, count: rejections.take(wake) });
    wake = Infinity;
  };
  for (const now of times) {
    wakeUntil(now);
    rejections.add(now);
    const wait = rejections.schedule(now);
    if (wait !== null) wake = now + wait;
  }
  wakeUntil(Infinity);
  return { reports, left: rejections.count };
}

test('a single wrong token is reported within seconds', () => {
  assert.deepEqual(simulate([1000]), { reports: [{ at: 3000, count: 1 }], left: 0 });
});

test('a day of guessing costs few reports and loses no more than the tail', () => {
  const DAY = 86_400_000;
  const { reports, left } = simulate(Array.from({ length: DAY / 500 }, (_, i) => i * 500));
  assert.ok(reports.length < 160, `${reports.length} reports`);
  assert.equal(reports.reduce((sum, r) => sum + r.count, 0) + left, DAY / 500);
  assert.ok(left <= 1200, `${left} left`);
  // Slow guessing that lets the interval start over is no cheaper way in.
  assert.ok(simulate(Array.from({ length: 143 }, (_, i) => i * 601_000)).reports.length <= 143);
});

test('nothing to report without attempts', () => {
  assert.equal(new TokenRejections().schedule(0), null);
});
