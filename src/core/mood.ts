// Mood (SPEC §4.5, plan M1-12): per-character `mood` and `affinity`, 0–100. Mood drifts back to neutral analytically
// from `updatedAt` (no timer, nothing stored while it drifts); gains (petting; dev signals, which may be negative,
// M4-04; Pomodoro and chat later) add to the drifted value and re-date it. The band (`bandOf`) biases activity picks.
// Numbers live in `content/mood.ts`.
import { MOOD_BANDS, MOOD_DRIFT, MOOD_RANGE } from '../content/mood.ts';
import type { MoodBand, MoodState } from './types.ts';

export interface MoodGain {
  readonly mood: number;
  readonly affinity: number;
}

const clamp = (value: number): number => Math.min(MOOD_RANGE.max, Math.max(MOOD_RANGE.min, value));

/**
 * Mood at `now`: the stored value with its distance to neutral halved every `MOOD_DRIFT.halfLifeMs` since
 * `updatedAt`. A stamp after `now` (the clock stepped back) counts as no time passed: the stored value, never a
 * drift away from neutral. So a far-future stamp freezes mood until the clock catches up or the next gain re-dates it
 * (`raiseMood` stamps `now`): intended, a stepped-back clock never invents drift.
 */
export function moodAt({ mood, updatedAt }: MoodState, now: number): number {
  const elapsed = Math.max(0, now - updatedAt);
  return MOOD_DRIFT.neutral + (mood - MOOD_DRIFT.neutral) * 0.5 ** (elapsed / MOOD_DRIFT.halfLifeMs);
}

/** The band of the mood at `now`: `low` below `MOOD_BANDS.lowBelow`, `high` from `MOOD_BANDS.highFrom`, else `mid`. */
export function bandOf(state: MoodState, now: number): MoodBand {
  const mood = moodAt(state, now);
  if (mood < MOOD_BANDS.lowBelow) return 'low';
  return mood >= MOOD_BANDS.highFrom ? 'high' : 'mid';
}

/** Adds `gain` (negative lowers) to the mood drifted to `now` and to affinity, each capped at the range, dated `now`. */
export const raiseMood = (state: MoodState, gain: MoodGain, now: number): MoodState => ({
  mood: clamp(moodAt(state, now) + gain.mood),
  affinity: clamp(state.affinity + gain.affinity),
  updatedAt: now,
});
