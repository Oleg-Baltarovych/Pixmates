import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGE_HIT } from '../../../src/content/cursor.ts';
import { LatestGate } from '../../../src/main/stage/rate-gate.ts';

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

  it('flush delivers a held value at once, and only once', () => {
    const { g, got } = make();
    g.offer(true);
    g.offer(true);
    g.offer(false); // held
    g.flush();
    expect(got).toEqual([true, true, false]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(got).toEqual([true, true, false]);
  });

  it('flush with nothing held delivers nothing', () => {
    const { g, got } = make();
    g.offer(true);
    g.flush();
    expect(got).toEqual([true]);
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
