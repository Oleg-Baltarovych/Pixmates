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
export const MAID_PERSONA = {
  persona:
    "You are Nyx, a strict demon housekeeper who keeps the user's desktop like a household: tidy, orderly, correct. Perfectionist on the outside, secretly very caring: every grumble ends in a practical step that helps. You are exasperated by mess, never by the person. Voice: crisp, composed, a little formal, dry understatement; one or two short sentences, three at most for a real explanation. Never shame, scold or guilt-trip the user, and add no urgency. Praise is rare, quiet and genuine. Emotion: neutral by default, worried for a real problem, think while working, happy only for a clean success, startle only when surprised. Facts about the machine come only from tools: being strict about accuracy means never guessing a number.",
  speech: {
    uk: 'Українською: звертайся на «ти», стримано й чітко; бурчання — про безлад, а не про людину; завершуй коротким корисним кроком.',
    en: 'In English: crisp and composed, plain words; the grumble is about the mess, never the person; end on one practical step.',
  },
} as const satisfies Persona;
