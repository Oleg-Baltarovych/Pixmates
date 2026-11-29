import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POINTER_SAMPLES, STAGE_HIT } from '../../../src/content/cursor.ts';
import { LatestGate } from '../../../src/main/stage/rate-gate.ts';
import { RateGate } from '../../../src/shared/rate-gate.ts';

const gate = (): RateGate => new RateGate(POINTER_SAMPLES.hz, POINTER_SAMPLES.burst);
const passed = (g: RateGate, times: readonly number[]): number => times.filter((t) => g.pass(t)).length;

describe('RateGate (stage:input pointer samples ≤ 30 Hz, plan M1-22)', () => {
  it('a flood of samples 1 ms apart passes only the burst, then ≤ 30 per second', () => {
    const g = gate();
    const flood = Array.from({ length: 1_000 }, (_, i) => 10_000 + i);
    const n = passed(g, flood);
    // 1 s of flood: one burst plus the refill.
    expect(n).toBeLessThanOrEqual(POINTER_SAMPLES.hz + POINTER_SAMPLES.burst);
    expect(n).toBeGreaterThanOrEqual(POINTER_SAMPLES.hz - 1);
  });

  it('an exact 30 Hz sender with ± 10 ms jitter loses nothing', () => {
    const g = gate();
    const period = 1_000 / POINTER_SAMPLES.hz;
    const times = Array.from({ length: 300 }, (_, i) => 5_000 + i * period + (i % 2 === 0 ? 10 : -10));
    expect(passed(g, times)).toBe(times.length);
  });

  it('over a long run the average stays at 30 Hz, whatever the sender does', () => {
    const g = gate();
    const times = Array.from({ length: 60_000 }, (_, i) => i * 5); // 200 Hz for 300 s
    const n = passed(g, times);
    expect(n / 300).toBeLessThanOrEqual(POINTER_SAMPLES.hz + 0.01);
  });

  it('a clock that steps back does not lock the gate', () => {
    const g = gate();
    expect(g.pass(1_000_000)).toBe(true);
    expect(g.pass(10)).toBe(true);
  });
});

describe('LatestGate (stage:hit, security review M1-22): rate-limited, the latest value always delivered', () => {
  const make = () => {
    const got: boolean[] = [];
    const g = new LatestGate<boolean>({
      hz: STAGE_HIT.hz,
      burst: STAGE_HIT.burst,
      now: () => Date.now(),
      deliver: (value) => got.push(value),
    });
    return { g, got };
  };
  beforeEach(() => {
    vi.useFakeTimers({ now: 50_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a flood passes the burst at once and only the newest of the rest, once the gate opens', () => {
    const { g, got } = make();
    for (let i = 0; i < 100; i++) g.offer(i === 99 || i % 2 === 0); // ends on i = 99 → true
    expect(got).toEqual([true, false]);
    vi.advanceTimersByTime(1_000);
    expect(got).toEqual([true, false, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never delivers an older value after a newer one', () => {
    const { g, got } = make();
    g.offer(true);
    g.offer(true);
    g.offer(false); // held
    vi.advanceTimersByTime(1);
    g.offer(true); // newer than the held one: replaces it
    vi.advanceTimersByTime(1_000);
    expect(got).toEqual([true, true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose drops a held value and leaves no timer', () => {
    const { g, got } = make();
    g.offer(true);
    g.offer(true);
    g.offer(false);
    g.dispose();
    g.offer(false);
    vi.advanceTimersByTime(1_000);
    expect(got).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
