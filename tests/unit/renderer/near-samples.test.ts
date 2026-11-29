import { describe, expect, it } from 'vitest';
import { NEAR_SAMPLES, POINTER_SAMPLES, STARTLE } from '../../../src/content/cursor.ts';
import { isNear, leftNear, type AlphaMask, type HitTarget } from '../../../src/renderer/stage/hit-test.ts';
import { RateGate } from '../../../src/shared/rate-gate.ts';

/** The stage's own gate (M1-28): what it sends must all pass main's (M1-22). */
const stageGate = (): RateGate => new RateGate(NEAR_SAMPLES.hz, NEAR_SAMPLES.burst);
const mainGate = (): RateGate => new RateGate(POINTER_SAMPLES.hz, POINTER_SAMPLES.burst);
const sent = (times: readonly number[]): number[] => {
  const g = stageGate();
  return times.filter((t) => g.pass(t));
};
const events = (hz: number, seconds: number, t0 = 1_000): number[] =>
  Array.from({ length: Math.round(hz * seconds) }, (_, i) => t0 + (i * 1_000) / hz);

describe('near-sample throttle (M1-28: the stage sends at most what main accepts)', () => {
  it.each([40, 60, 75, 125, 144, 240, 1_000])('mouse at %i Hz → ≤ 30 Hz sent, all accepted by main', (hz) => {
    const out = sent(events(hz, 10));
    const main = mainGate();
    expect(out.every((t) => main.pass(t))).toBe(true);
    expect(out.length / 10).toBeLessThanOrEqual(POINTER_SAMPLES.hz + 0.2);
  });

  it.each([40, 60, 75, 125, 144, 240])('mouse at %i Hz → close to the full 30 Hz (no samples wasted)', (hz) => {
    // A strict "≥ 33.3 ms since the last" filter sends 20 Hz from a 40 Hz mouse; the half-gap tolerance keeps ~30.
    expect(sent(events(hz, 10)).length / 10).toBeGreaterThanOrEqual(POINTER_SAMPLES.hz * 0.95);
  });

  it('a slower mouse is passed through untouched', () => {
    const times = events(25, 4);
    expect(sent(times)).toEqual(times);
  });

  it('with IPC delays that vary by up to a quarter gap, main drops nothing', () => {
    const out = sent(events(144, 10));
    const quarter = 1_000 / POINTER_SAMPLES.hz / 4;
    const main = mainGate();
    const jittered = out.map((t, i) => t + (i % 2 === 0 ? quarter : 0));
    expect(jittered.every((t) => main.pass(t))).toBe(true);
  });

  // The bound the stage's half-gap tolerance leaves inside main's one gap: two stage samples can be as close as half a
  // gap; IPC that delays the earlier one by another half gap still passes, a hair more is dropped.
  const half = 1_000 / POINTER_SAMPLES.hz / 2;
  const delayed = (extra: number): boolean[] => {
    // A burst the stage lets through back to back (half a gap apart), then steady 30 Hz; the first two arrive late.
    const out = sent([1_000, 1_000 + half, 1_000 + 3 * half, 1_000 + 5 * half, 1_000 + 7 * half]);
    expect(out).toHaveLength(5);
    const main = mainGate();
    return out.map((t, i) => main.pass(i < 2 ? t + extra : t));
  };

  it('IPC delays varying by exactly half a gap: main drops nothing', () => {
    expect(delayed(half).every(Boolean)).toBe(true);
  });

  it('IPC delays varying by just past half a gap: main drops a sample (the bound is tight)', () => {
    expect(delayed(half + 0.5).every(Boolean)).toBe(false);
  });
});

// A 48 × 56 frame drawn at 2 DIP per art px, top-left at (1000, 500): box 1000…1096 × 500…612.
const mask: AlphaMask = { width: 48, height: 56, alpha: new Uint8Array(48 * 56) };
const target = (visible = true): HitTarget => ({
  mask,
  rect: { x: 0, y: 0, w: 48, h: 56 },
  x: 1_000,
  y: 500,
  pixelDip: 2,
  visible,
});

describe('isNear (M1-28: pointer samples only near a shown character)', () => {
  const margin = NEAR_SAMPLES.marginArt * 2; // DIP at 2 DIP per art px

  it('inside the frame (transparent pixels too) and within the margin around it', () => {
    expect(isNear([target()], 1_048, 556, NEAR_SAMPLES.marginArt)).toBe(true);
    expect(isNear([target()], 1_000 - margin, 500 - margin, NEAR_SAMPLES.marginArt)).toBe(true);
    expect(isNear([target()], 1_096 + margin - 0.01, 612 + margin - 0.01, NEAR_SAMPLES.marginArt)).toBe(true);
  });

  it('outside the margin is not near', () => {
    expect(isNear([target()], 1_000 - margin - 0.01, 556, NEAR_SAMPLES.marginArt)).toBe(false);
    expect(isNear([target()], 1_048, 612 + margin, NEAR_SAMPLES.marginArt)).toBe(false);
  });

  it('a hidden character is never near (no samples while hidden)', () => {
    expect(isNear([target(false)], 1_048, 556, NEAR_SAMPLES.marginArt)).toBe(false);
    expect(isNear([], 1_048, 556, NEAR_SAMPLES.marginArt)).toBe(false);
  });

  it('the zone covers every point within STARTLE.nearArt of the body centre (where the core measures a startle)', () => {
    // Body centre of the frame box (core `bodyAt`: mid x, half the height above the feet) = (1048, 556).
    const near = STARTLE.nearArt * 2; // DIP at 2 DIP per art px
    for (let i = 0; i < 32; i++) {
      const a = (i / 32) * 2 * Math.PI;
      expect(isNear([target()], 1_048 + Math.cos(a) * near, 556 + Math.sin(a) * near, NEAR_SAMPLES.marginArt)).toBe(
        true,
      );
    }
  });
});

describe('leftNear (M1-28 review: the character moves away from a still cursor)', () => {
  const m = NEAR_SAMPLES.marginArt;

  it('a sample went out and the cursor is no longer near → leave', () => {
    expect(leftNear(true, { x: 1_048, y: 556 }, [{ ...target(), x: 3_000 }], m)).toBe(true);
    expect(leftNear(true, undefined, [target()], m)).toBe(true);
    expect(leftNear(true, { x: 1_048, y: 556 }, [target(false)], m)).toBe(true);
  });

  it('still near, or nothing sent since the last leave → no leave (and never a sample without motion)', () => {
    expect(leftNear(true, { x: 1_048, y: 556 }, [target()], m)).toBe(false);
    expect(leftNear(false, { x: 1_048, y: 556 }, [{ ...target(), x: 3_000 }], m)).toBe(false);
    expect(leftNear(false, undefined, [], m)).toBe(false);
  });
});
