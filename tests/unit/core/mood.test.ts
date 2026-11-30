import { describe, expect, it } from 'vitest';
import { MOOD_BANDS, MOOD_DRIFT, MOOD_GAIN, MOOD_RANGE, NEW_CHARACTER_MOOD } from '../../../src/content/mood.ts';
import { bandOf, moodAt, raiseMood } from '../../../src/core/mood.ts';
import type { MoodState } from '../../../src/core/types.ts';

const NOW = 1_000_000.5;
const HALF = MOOD_DRIFT.halfLifeMs;
const N = MOOD_DRIFT.neutral;

const mood = (value: number, updatedAt = NOW, affinity = 10): MoodState => ({ mood: value, affinity, updatedAt });

describe('moodAt: analytic drift back to neutral', () => {
  it('is the stored value at its own time (fractional now)', () => {
    expect(moodAt(mood(80), NOW)).toBe(80);
  });

  it('halves the distance to neutral every half-life, from above and from below', () => {
    expect(moodAt(mood(N + 40), NOW + HALF)).toBeCloseTo(N + 20, 9);
    expect(moodAt(mood(N + 40), NOW + 2 * HALF)).toBeCloseTo(N + 10, 9);
    expect(moodAt(mood(N - 40), NOW + HALF)).toBeCloseTo(N - 20, 9);
  });

  it('moves toward neutral monotonically and never crosses it', () => {
    let previous = 90;
    for (let t = 1; t <= 50; t++) {
      const value = moodAt(mood(90), NOW + t * (HALF / 4));
      expect(value).toBeLessThan(previous);
      expect(value).toBeGreaterThanOrEqual(N);
      previous = value;
    }
  });

  it('neutral stays neutral', () => {
    expect(moodAt(mood(N), NOW + 3 * HALF)).toBe(N);
  });

  it('after a very long absence (a year) it is neutral, finite', () => {
    const value = moodAt(mood(100), NOW + 365 * 24 * 3_600_000);
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeCloseTo(N, 9);
  });

  it('a stamp after now (the clock stepped back) reads as the stored value: no drift away from neutral', () => {
    // Positive control: the same distance forward does drift.
    expect(moodAt(mood(80, NOW), NOW + HALF)).toBeLessThan(80);
    expect(moodAt(mood(80, NOW + HALF), NOW)).toBe(80);
    expect(moodAt(mood(20, NOW + 100 * HALF), NOW)).toBe(20);
  });
});

describe('bandOf', () => {
  it('splits at the content thresholds: low below, high from, mid between (exact boundaries)', () => {
    expect(bandOf(mood(MOOD_BANDS.lowBelow - 0.001), NOW)).toBe('low');
    expect(bandOf(mood(MOOD_BANDS.lowBelow), NOW)).toBe('mid');
    expect(bandOf(mood(MOOD_BANDS.highFrom - 0.001), NOW)).toBe('mid');
    expect(bandOf(mood(MOOD_BANDS.highFrom), NOW)).toBe('high');
    expect(bandOf(mood(MOOD_RANGE.min), NOW)).toBe('low');
    expect(bandOf(mood(MOOD_RANGE.max), NOW)).toBe('high');
  });

  it('a new character is mid', () => {
    expect(bandOf({ ...NEW_CHARACTER_MOOD, updatedAt: NOW }, NOW)).toBe('mid');
  });

  it('reads the drifted mood: a high mood falls back to mid with time', () => {
    const high = mood(MOOD_BANDS.highFrom + 10);
    expect(bandOf(high, NOW)).toBe('high');
    expect(bandOf(high, NOW + 4 * HALF)).toBe('mid');
  });
});

describe('raiseMood', () => {
  const gain = MOOD_GAIN.petted;

  it('adds the gain to the drifted mood and to affinity, re-dated now', () => {
    const before = mood(N + 20, NOW - HALF, 10);
    expect(raiseMood(before, gain, NOW)).toEqual({
      mood: moodAt(before, NOW) + gain.mood,
      affinity: 10 + gain.affinity,
      updatedAt: NOW,
    });
  });

  it('affinity does not drift: only gains change it', () => {
    const later = raiseMood(mood(N, NOW - 10 * HALF, 42), { mood: 0, affinity: 0 }, NOW);
    expect(later.affinity).toBe(42);
  });

  it('caps both at the range maximum', () => {
    expect(raiseMood(mood(MOOD_RANGE.max - 0.5, NOW, MOOD_RANGE.max), gain, NOW)).toEqual({
      mood: MOOD_RANGE.max,
      affinity: MOOD_RANGE.max,
      updatedAt: NOW,
    });
  });

  it('keeps the fractional drifted value: never rounds (M1-19 stores it unrounded)', () => {
    const raised = raiseMood(mood(N + 20, NOW - HALF / 3, 10), gain, NOW);
    expect(Number.isInteger(raised.mood)).toBe(false);
    expect(raised.mood).toBeCloseTo(N + 20 * 0.5 ** (1 / 3) + gain.mood, 9);
  });

  it('a stamp after now (the clock stepped back): gains on the stored value and re-dates to now', () => {
    const raised = raiseMood(mood(60, NOW + HALF, 10), gain, NOW);
    expect(raised).toEqual({ mood: 60 + gain.mood, affinity: 10 + gain.affinity, updatedAt: NOW });
    // Drift resumes from now, not from the future stamp.
    expect(moodAt(raised, NOW + HALF)).toBeLessThan(raised.mood);
  });
});

describe('content: mood numbers', () => {
  it('neutral and the bands sit inside the range in order; drift and gains are positive', () => {
    expect(MOOD_RANGE.min).toBeLessThan(MOOD_BANDS.lowBelow);
    expect(MOOD_BANDS.lowBelow).toBeLessThanOrEqual(N);
    expect(N).toBeLessThan(MOOD_BANDS.highFrom);
    expect(MOOD_BANDS.highFrom).toBeLessThanOrEqual(MOOD_RANGE.max);
    expect(NEW_CHARACTER_MOOD.mood).toBe(N);
    expect(HALF).toBeGreaterThan(0);
    for (const [source, g] of Object.entries(MOOD_GAIN)) {
      expect(g.mood, source).toBeGreaterThan(0);
      expect(g.affinity, source).toBeGreaterThanOrEqual(0);
    }
  });
});
