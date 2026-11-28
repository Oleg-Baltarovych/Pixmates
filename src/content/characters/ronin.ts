// ronin: calm, laconic, speaks with his eyes (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';

export const RONIN_ACTIVITIES = [
  // Long meditation.
  {
    id: 'meditate',
    does: { kind: 'play', anim: 'think', durationMs: { min: 6_000, max: 10_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 20_000,
  },
  // Stands guard, perfectly still.
  {
    id: 'keep_watch',
    does: { kind: 'idle', durationMs: { min: 6_000, max: 10_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 15_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Stoic: stands and meditates; barely fidgets, waves only when happy. */
export const RONIN_TUNING = {
  stand: { weight: 3 },
  fidget: { weight: 0.5 },
  stroll: { weight: 1.5 },
  think: { weight: 1.5 },
  wave: { weight: 0.2, moods: ['high'] },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** A slight shift of weight, nothing more. */
export const RONIN_CURSOR = { poked: 'idle_b' } as const satisfies Partial<CursorAnims>;
