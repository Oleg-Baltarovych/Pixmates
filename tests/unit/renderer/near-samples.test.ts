import { describe, expect, it } from 'vitest';
import { NEAR_SAMPLES, POINTER_SAMPLES, STARTLE } from '../../../src/content/cursor.ts';
import { isNear, type AlphaMask, type HitTarget } from '../../../src/renderer/stage/hit-test.ts';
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

  it('the zone covers every point a startle pass can be measured from', () => {
    // The core measures a startle on a path that comes within `STARTLE.nearArt` of the body centre; the zone reaches
    // at least that far from the centre in every direction, so both ends of such a pass near the centre are sent.
    const halfW = 48 / 2;
    expect(halfW + NEAR_SAMPLES.marginArt).toBeGreaterThanOrEqual(STARTLE.nearArt);
  });
});
