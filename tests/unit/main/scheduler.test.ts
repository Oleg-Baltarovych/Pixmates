import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAKE_EARLY_FIRE_MS, WAKE_MIN_GAP_MS } from '../../../src/content/behavior.ts';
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

  it('a wall clock stepped back while a timer is pending fires on time, so the core can re-base (no 1 h freeze)', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(Date.now() + 10 * 60_000);
    vi.advanceTimersByTime(5 * 60_000);
    vi.setSystemTime(Date.now() - 3_600_000); // the timer queue keeps its own time; only the wall clock moves
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);
  });

  it('a clock stepped back after a fire does not stretch the 10 Hz gap over the step', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_000_100);
    vi.advanceTimersByTime(100);
    expect(fired).toHaveLength(1);
    vi.setSystemTime(Date.now() - 3_600_000);
    scheduler.schedule(Date.now() + 1_000);
    vi.advanceTimersByTime(1_000);
    expect(fired).toHaveLength(2);
  });

  it(`a timer that fires up to WAKE_EARLY_FIRE_MS early re-arms for the rest instead of firing early`, () => {
    let skew = 0;
    const fired: number[] = [];
    const scheduler = new WakeScheduler({
      now: () => Date.now() - skew,
      onDue: () => {
        fired.push(Date.now() - skew);
      },
    });
    const at = Date.now() + 1_000;
    scheduler.schedule(at);
    skew = WAKE_EARLY_FIRE_MS; // main's clock reads this much behind when the timer fires
    vi.advanceTimersByTime(1_000);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(WAKE_EARLY_FIRE_MS);
    expect(fired).toEqual([at]);
  });

  it('an unchanged deadline keeps the pending timer (no clear + re-arm per step)', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule(1_000_500);
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    for (let i = 0; i < 10; i++) scheduler.schedule(1_000_500);
    expect(set).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(fired).toEqual([1_000_500]);
    // After it fired, the same value is a new deadline again (already passed → next turn).
    scheduler.schedule(1_000_500);
    vi.advanceTimersByTime(WAKE_MIN_GAP_MS);
    expect(fired).toEqual([1_000_500, 1_000_600]);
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
