// Idle activities (SPEC §4.3, plan M1 Design → Activities): the M1 shared set from existing animations and the
// picker's numbers. Data only; `core/activities.ts` reads them. Owner of the numbers: persona-designer (+ the owner by
// eye at M1-33); per-character tuning and own activities: `characters/<id>.ts` (M1-15). Starting values below.
import type { ActivityDef } from '../core/types.ts';

export const ACTIVITY_PICK = {
  /**
   * Weight multipliers for the most recent picks, newest first: the last activity counts ¼, the one before ½, then ¾;
   * older ones count fully. Keeps the character from repeating itself without forbidding a repeat.
   */
  recentPenalty: [0.25, 0.5, 0.75],
  /** When nothing may start (every candidate cooling down or out of place), hold the base idle this long, ms. */
  fallbackIdleMs: 4_000,
} as const;

/**
 * M1 shared set (SPEC §4.3): stand, fidget, stroll to a random reachable x, sit on the edge (window tops only: on
 * the floor the legs would hang under the work area), think, wave. Weights keep every activity under 30 % of picks
 * and of idle time in every mood band (`tests/unit/core/activities.test.ts`, 10 k picks). `moodWeight` (M1-12, SPEC
 * §4.5) multiplies the weight in a band: a cheerful character fidgets and waves more, a low one sits and thinks more (stroll is left
 * unbiased: it already takes the most idle time, near the 30 % cap).
 */
export const SHARED_ACTIVITIES = [
  {
    id: 'stand',
    does: { kind: 'idle', durationMs: { min: 3_000, max: 6_000 } },
    weight: 2.5,
    where: ['floor', 'window_top'],
    cooldownMs: 0,
  },
  {
    id: 'fidget',
    does: { kind: 'play', anim: 'idle_b', durationMs: { min: 3_000, max: 6_000 } },
    weight: 2,
    where: ['floor', 'window_top'],
    moodWeight: { high: 1.25 },
    cooldownMs: 0,
  },
  {
    // 24–160 art px = 1.2–8 s of walking at WALK_TRAVEL (20 art px/s).
    id: 'stroll',
    does: { kind: 'stroll', distanceArt: { min: 24, max: 160 } },
    weight: 2.5,
    where: ['floor', 'window_top'],
    cooldownMs: 0,
  },
  {
    id: 'sit',
    does: { kind: 'sit', durationMs: { min: 8_000, max: 16_000 } },
    weight: 2,
    where: ['window_top'],
    // 1.25, not think's 1.5: sit's long holds already take the most window-top time in a low mood.
    moodWeight: { low: 1.25 },
    cooldownMs: 30_000,
  },
  {
    id: 'think',
    does: { kind: 'play', anim: 'think', durationMs: { min: 3_000, max: 6_000 } },
    weight: 2,
    where: ['floor', 'window_top'],
    moodWeight: { low: 1.5 },
    cooldownMs: 10_000,
  },
  {
    // Two loops of `wave` (8 frames at 8 fps). A cheerful gesture: not in a low mood.
    id: 'wave',
    does: { kind: 'play', anim: 'wave', durationMs: { min: 2_000, max: 2_000 } },
    weight: 1,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    moodWeight: { high: 2 },
    cooldownMs: 60_000,
  },
  // `ActivityDef<string>`: `ActivityId` is derived from this list, so the list cannot be checked against it.
] as const satisfies readonly ActivityDef<string>[];

/** The ids of the shared set. */
export type SharedActivityId = (typeof SHARED_ACTIVITIES)[number]['id'];

/** What a character may change of a shared activity: how often, in which mood, how soon again. Never its animation. */
export interface SharedTuning {
  readonly weight?: number;
  readonly moodWeight?: NonNullable<ActivityDef['moodWeight']>;
  readonly moods?: NonNullable<ActivityDef['moods']>;
  readonly cooldownMs?: number;
}

/**
 * A character's catalogue (M1-15): the shared set with that character's tuning applied, then its own activities. A tiny
 * pure merge, so every number stays in `content/characters/<id>.ts`. `moodWeight` merges per band (a tuned band
 * replaces that band's shared multiplier, the other shared bands stay); `weight`, `moods` and `cooldownMs` replace the
 * shared value. Pinned by `tests/unit/core/characters-content.test.ts` (catalogueOf).
 */
export function catalogueOf(
  tuning: Readonly<Partial<Record<SharedActivityId, SharedTuning>>>,
  own: readonly ActivityDef[],
): readonly ActivityDef[] {
  const tuned = SHARED_ACTIVITIES.map((def): ActivityDef => {
    const t = tuning[def.id];
    if (t === undefined) return def;
    const shared: ActivityDef['moodWeight'] = 'moodWeight' in def ? def.moodWeight : undefined;
    const moodWeight = t.moodWeight === undefined ? shared : { ...shared, ...t.moodWeight };
    return { ...def, ...t, ...(moodWeight === undefined ? {} : { moodWeight }) };
  });
  return [...tuned, ...own];
}
