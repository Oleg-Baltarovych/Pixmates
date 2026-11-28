// coder: sleepy, dry humour (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';

export const CODER_ACTIVITIES = [
  // Stares at an invisible bug.
  {
    id: 'stare',
    does: { kind: 'play', anim: 'think', durationMs: { min: 5_000, max: 9_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 30_000,
  },
  // A heavy sigh.
  {
    id: 'sigh',
    does: { kind: 'play', anim: 'worried', durationMs: { min: 2_000, max: 2_000 } },
    weight: 0.8,
    where: ['floor', 'window_top'],
    cooldownMs: 90_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Sedentary: sits and thinks; seldom strolls or waves. */
export const CODER_TUNING = {
  stand: { weight: 2 },
  fidget: { weight: 1.5 },
  stroll: { weight: 1.5 },
  sit: { weight: 3 },
  think: { weight: 3 },
  wave: { weight: 0.5 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** A low-effort wave. */
export const CODER_CURSOR = { poked: 'wave' } as const satisfies Partial<CursorAnims>;
