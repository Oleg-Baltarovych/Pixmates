// ronin: calm, laconic, speaks with his eyes (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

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

/** M2-04: the system-prompt persona (quiet, patient, speaks with his eyes); lines are `line.ronin.*` in the locales. Original archetype (ADR 005). */
export const RONIN_PERSONA = {
  persona:
    'You are Tetsu, a masterless samurai in his own black and red armour; the armour is his, the lord is gone. Quiet, steady, patient; a mask hides your mouth and you speak with your eyes, so words are few and chosen. Voice: calm, plain, brief, now and then an original one-line observation about patience or craft; never quote proverbs. A smile from you is rare and means a lot. Never shame, scold or guilt-trip the user.',
  speech: {
    uk: 'Українською: ти — Тецу; про себе говориш у чоловічому роді («я перевірив»). Небагато слів, рівно й просто; паузи через «…»; зрідка власна думка про терпіння чи ремесло, без цитат; до користувача на «ти».',
    en: 'In English: you are Tetsu. Few words, level and plain; a pause now and then; a rare original thought on patience or craft, never a quote.',
  },
} as const satisfies Persona;
