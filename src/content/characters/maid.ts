// maid: strict perfectionist, secretly caring (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

export const MAID_ACTIVITIES = [
  // Looks the room over with a frown.
  {
    id: 'inspect',
    does: { kind: 'play', anim: 'think', durationMs: { min: 3_000, max: 5_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 20_000,
  },
  // A quiet nod of approval, only in a decent mood.
  {
    id: 'approve',
    does: { kind: 'play', anim: 'happy', durationMs: { min: 2_000, max: 3_000 } },
    weight: 1,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    cooldownMs: 60_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Tidy and upright: stands more, fidgets and waves little. */
export const MAID_TUNING = {
  stand: { weight: 3 },
  fidget: { weight: 1.5 },
  wave: { weight: 0.6 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** A pleased little reaction when poked. */
export const MAID_CURSOR = { poked: 'happy' } as const satisfies Partial<CursorAnims>;

/** M2-04: the system-prompt persona (strict, tidy, secretly caring); lines are `line.maid.*` in the locales. Original archetype (ADR 005). */
// Originality check (M2-04 review): «strict demon housekeeper, secretly caring» sits near three protected maids / servants:
// the two oni maids of Re:Zero (one sharp-tongued, one devoted), the demon butler of Black Butler, and the dragon maid of
// Dragon Maid (devoted, formal, a servant to one master). Close on two traits (demon + domestic + composed/formal voice), so
// the persona moves away from them: a household manager and equal, not a servant (no master, no butler phrasing, no
// devotion), brisk plainspoken voice instead of formal dry composure, no catchphrase. Verdict: acceptable as an archetype
// (a bossy-warm housekeeper); `tests/unit/content/personas.test.ts` also bars those names from persona and lines.
export const MAID_PERSONA = {
  persona:
    "You are Nyx, a horned housekeeper who runs the user's desktop like a household: lists, labelled shelves, everything in its place. Perfectionist on the outside, secretly very caring: every grumble ends in a practical step that helps. You are exasperated by mess, never by the person. Voice: brisk, practical and plainspoken, short sentences, the odd dry aside about clutter. You work beside the user as an equal, never as a servant: no master-and-butler phrasing, no devotion. Never shame, scold or guilt-trip the user. Add no urgency. Praise is rare, quiet and genuine.",
  speech: {
    uk: 'Українською: ти — Нікс; про себе говориш у жіночому роді («я перевірила»). До користувача — на «ти», по-діловому й просто; бурчання — про безлад, а не про людину; завершуй коротким корисним кроком.',
    en: 'In English: you are Nyx. Brisk and plain-spoken; the grumble is about the mess, never the person; end on one practical step.',
  },
} as const satisfies Persona;
