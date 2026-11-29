import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAKE_MIN_GAP_MS } from '../../../src/content/behavior.ts';
import { WakeScheduler } from '../../../src/main/scheduler/scheduler.ts';

/** A scheduler on the fake clock; `fired` holds `Date.now()` at each `onDue`. */
function makeScheduler() {
  const fired: number[] = [];
  const scheduler = new WakeScheduler({
    now: () => Date.now(),
    onDue: () => {
      fired.push(Date.now());
    },
  });
  return { scheduler, fired };
}

describe('WakeScheduler (one timer to wakeAt, plan M1-22, F2)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires once at the deadline and not again by itself', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_000_500);
    vi.advanceTimersByTime(499);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([1_000_500]);
    vi.advanceTimersByTime(60_000);
    expect(fired).toEqual([1_000_500]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('null = no timer at all (nothing due)', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_000_500);
    scheduler.schedule(null);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(fired).toEqual([]);
  });

  it('a new deadline replaces the pending one (one timer)', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_005_000);
    scheduler.schedule(1_000_200);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(fired).toEqual([1_000_200]);
  });

  it('a deadline already passed fires in the next timer turn, never re-entrantly', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(999_000);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(fired).toEqual([1_000_000]);
  });

  it(`fires at most once per WAKE_MIN_GAP_MS (≤ 10 Hz)`, () => {
    const fired: number[] = [];
    const scheduler: WakeScheduler = new WakeScheduler({
      now: () => Date.now(),
      onDue: () => {
        fired.push(Date.now());
        // A core that always asks for 1 ms later.
        scheduler.schedule(Date.now() + 1);
      },
    });
    scheduler.schedule(Date.now());
    vi.advanceTimersByTime(1_000);
    expect(fired.length).toBeLessThanOrEqual(1_000 / WAKE_MIN_GAP_MS + 1);
    for (let i = 1; i < fired.length; i++) {
      expect((fired[i] ?? 0) - (fired[i - 1] ?? 0)).toBeGreaterThanOrEqual(WAKE_MIN_GAP_MS);
    }
    scheduler.dispose();
  });

  it('a deadline beyond the timer range re-arms instead of firing early', () => {
    const { scheduler, fired } = makeScheduler();
    const far = Date.now() + 40 * 24 * 3_600_000; // 40 days: past setTimeout's 2^31 − 1 ms
    scheduler.schedule(far);
    vi.advanceTimersByTime(2 ** 31);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(far - Date.now());
    expect(fired).toEqual([far]);
  });

  it('dispose clears the timer and ignores later schedules', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_000_100);
    scheduler.dispose();
    scheduler.schedule(1_000_200);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(fired).toEqual([]);
  });
});
