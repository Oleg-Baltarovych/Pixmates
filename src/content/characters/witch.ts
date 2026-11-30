// witch: unsure apprentice, still learning (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';

export const WITCH_ACTIVITIES = [
  // A spell that did not quite work.
  {
    id: 'fumble',
    does: { kind: 'play', anim: 'worried', durationMs: { min: 2_000, max: 3_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 45_000,
  },
  // Rehearses an incantation under her breath.
  {
    id: 'mutter',
    does: { kind: 'play', anim: 'talk', durationMs: { min: 3_000, max: 4_000 } },
    weight: 1.2,
    where: ['floor', 'window_top'],
    cooldownMs: 30_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Fidgety and thoughtful. */
export const WITCH_TUNING = {
  stand: { weight: 2 },
  fidget: { weight: 2.5 },
  think: { weight: 2.5 },
  wave: { weight: 1.2 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** Flustered "oh! um..." when poked. */
export const WITCH_CURSOR = { poked: 'talk' } as const satisfies Partial<CursorAnims>;
