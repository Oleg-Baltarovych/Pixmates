// knight: noble coward (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';

export const KNIGHT_ACTIVITIES = [
  // Keeps a solemn watch.
  {
    id: 'guard_post',
    does: { kind: 'idle', durationMs: { min: 8_000, max: 12_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 20_000,
  },
  // A nervous glance around.
  {
    id: 'fret',
    does: { kind: 'play', anim: 'worried', durationMs: { min: 2_000, max: 3_000 } },
    weight: 1,
    where: ['floor', 'window_top'],
    cooldownMs: 60_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Dutiful: stands guard, salutes (waves) readily, seldom sits. */
export const KNIGHT_TUNING = {
  stand: { weight: 3 },
  fidget: { weight: 1.5 },
  sit: { weight: 1 },
  wave: { weight: 1.5 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** Jumps when poked, as a noble coward would. */
export const KNIGHT_CURSOR = { poked: 'startle' } as const satisfies Partial<CursorAnims>;
