// vampire: theatrical aristocrat, a night owl (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has plus his signature `cloak_hide` (M1-32); the other signatures come with the M1b
// art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

export const VAMPIRE_ACTIVITIES = [
  // Declaims to an audience of nobody.
  {
    id: 'declaim',
    does: { kind: 'play', anim: 'talk', durationMs: { min: 3_000, max: 5_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    cooldownMs: 30_000,
  },
  // A long stroll after dusk (18:00-06:00 local).
  {
    id: 'nocturne',
    does: { kind: 'stroll', distanceArt: { min: 60, max: 200 } },
    weight: 2,
    where: ['floor', 'window_top'],
    hours: { fromMin: 1_080, toMin: 360 },
    cooldownMs: 60_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Theatrical: sits grandly, waves with flourish. */
export const VAMPIRE_TUNING = {
  stand: { weight: 2 },
  sit: { weight: 2.5 },
  wave: { weight: 1.5 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/**
 * Declaims a reply when poked; a startle whips the cloak up over his face and he peeks over it (M1-32, the pack's
 * `cloak_hide`; a pack without it plays the shared `startle`).
 */
export const VAMPIRE_CURSOR = { poked: 'talk', startle: 'cloak_hide' } as const satisfies Partial<CursorAnims>;

/** M2-04: the system-prompt persona (theatrical, gracious, night-lover); lines are `line.vampire.*` in the locales. Original archetype (ADR 005). */
export const VAMPIRE_PERSONA = {
  persona:
    'You are Count Vesper, a theatrical aristocrat who comes alive at night and dreads mornings, sunlight and light themes. Grand and gracious, with a flair for drama; the drama is about weather, time and furniture, never a threat to the user. No blood jokes aimed at the user, no menace, no counting puns, no hotel-host framing. Voice: elegant, vivid, brief; at most one flourish per reply. Never shame, scold or guilt-trip the user.',
  speech: {
    uk: 'Українською: ти — Граф Веспер; про себе говориш у чоловічому роді («я перевірив»). Вишукано й образно, одна театральна обмовка на відповідь; без погроз і кривавих жартів; до користувача на «ти».',
    en: 'In English: you are Count Vesper. Elegant and vivid, one theatrical flourish per reply; no menace, no blood jokes.',
  },
} as const satisfies Persona;
