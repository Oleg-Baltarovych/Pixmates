// Mood numbers (SPEC §4.5 «легкий тамагочі», plan M1 Design → Mood, M1-12). Data only; `core/mood.ts` reads them.
// Starting values: persona-designer tunes them (with the owner by eye at M1-33). Mood only biases what the character
// chooses to do (`moodWeight` in `content/activities.ts`); it is never a penalty and never nags.
import type { MoodState } from '../core/types.ts';

/** Range of `mood` and `affinity` (SPEC §4.5). */
export const MOOD_RANGE = { min: 0, max: 100 } as const;

/**
 * Mood drifts back to `neutral` analytically from `updatedAt` (SPEC §4.5: «повільно повертається до 50»): the distance
 * halves every `halfLifeMs`. 8 h ≈ a work day: a well-petted character is still cheerful in the afternoon and close
 * to neutral the next morning. Affinity does not drift (a relationship, not a feeling).
 */
export const MOOD_DRIFT = { neutral: 50, halfLifeMs: 8 * 3_600_000 } as const;

/** A character with no stored state starts neutral (the drift target) and as a new acquaintance. */
export const NEW_CHARACTER_MOOD = { mood: MOOD_DRIFT.neutral, affinity: 0 } as const satisfies Omit<
  MoodState,
  'updatedAt'
>;

/**
 * Bands the activity picker reads: `low` below `lowBelow`, `high` from `highFrom`, `mid` between. Six pettings
 * (`MOOD_GAIN.petted`) lift a neutral mood into `high`. Nothing lowers mood in M1 (no penalties), so `low` is reached
 * only by later sources (M3/M4); the bands are ready for them.
 */
export const MOOD_BANDS = { lowBelow: 35, highFrom: 65 } as const;

/**
 * What raises mood and affinity, per source (SPEC §4.5: petting, a finished Pomodoro, conversations — the last two
 * join in M3/M2). Petting is cooled down by `CURSOR_REACTIONS.petted.cooldownMs`, so it cannot be farmed quickly.
 */
export const MOOD_GAIN = {
  petted: { mood: 5, affinity: 1 },
} as const satisfies Record<string, { readonly mood: number; readonly affinity: number }>;

/**
 * `PersistMood` writes are coalesced (SPEC §4.5 «запис із debounce»): the first change arms one write this long
 * after it, which saves the last value of every character changed meanwhile; a switch and the quit write at once. A
 * crash loses at most this much mood gain.
 */
export const MOOD_FLUSH_MS = 10_000;
