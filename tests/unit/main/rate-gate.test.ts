import { describe, expect, it } from 'vitest';
import { POINTER_SAMPLES } from '../../../src/content/cursor.ts';
import { RateGate } from '../../../src/main/stage/rate-gate.ts';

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
