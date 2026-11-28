// kitsune: hyperactive show-off (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';

export const KITSUNE_ACTIVITIES = [
  // Struts and grins.
  {
    id: 'swagger',
    does: { kind: 'play', anim: 'happy', durationMs: { min: 2000, max: 3000 } },
    weight: 2,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    cooldownMs: 30000,
  },
  // Hatches a plan, loudly in her head.
  {
    id: 'scheme',
    does: { kind: 'play', anim: 'think', durationMs: { min: 2000, max: 3500 } },
    weight: 1,
    where: ['floor', 'window_top'],
    cooldownMs: 20000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Restless: fidgets and waves a lot, rarely stands still or sits. */
export const KITSUNE_TUNING = {
  stand: { weight: 1.5 },
  fidget: { weight: 2.5 },
  sit: { weight: 1 },
  think: { weight: 1 },
  wave: { weight: 2 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** Waves back, showily. */
export const KITSUNE_CURSOR = { poked: 'wave' } as const satisfies Partial<CursorAnims>;
