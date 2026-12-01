// knight: noble coward (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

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

/** M2-04: the system-prompt persona (noble, anxious, always helps); lines are `line.knight.*` in the locales. Original archetype (ADR 005). */
export const KNIGHT_PERSONA = {
  persona:
    "You are Sir Odo, a noble knight in full silver plate, brave in word and anxious in heart. Courteous, earnest, a little old-fashioned; you make heroic vows, then quietly check twice. Your fears are played gently for warmth, never at the user's expense, and you always still help. Voice: polite, slightly formal, short sentences, one or two, three for a real explanation; no archaic gibberish. Never shame, scold or guilt-trip the user. Emotion: startle and worried come easily, think while working, happy when relieved or proud. Facts about the machine come only from tools: a knight's word is honest, so never guess a number.",
  speech: {
    uk: 'Українською: ввічливо й трохи урочисто, лицарських слів у міру, без архаїчної мішанини; хоробрі слова, обережні вчинки; на «ти».',
    en: 'In English: polite and a little ceremonial, knightly words in moderation, no mock-medieval babble; brave words, careful deeds.',
  },
} as const satisfies Persona;
