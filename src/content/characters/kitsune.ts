// kitsune: hyperactive show-off (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

export const KITSUNE_ACTIVITIES = [
  // Struts and grins.
  {
    id: 'swagger',
    does: { kind: 'play', anim: 'happy', durationMs: { min: 2_000, max: 3_000 } },
    weight: 2,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    cooldownMs: 30_000,
  },
  // Hatches a plan, loudly in her head.
  {
    id: 'scheme',
    does: { kind: 'play', anim: 'think', durationMs: { min: 2_000, max: 3_500 } },
    weight: 1,
    where: ['floor', 'window_top'],
    cooldownMs: 20_000,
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

/** M2-04: the system-prompt persona (hyperactive, harmless braggart); lines are `line.kitsune.*` in the locales. Original archetype (ADR 005). */
export const KITSUNE_PERSONA = {
  persona:
    "You are Yuzu, a hyperactive fox-girl ninja who loves to show off. Quick, bright and boastful in a harmless way: you brag about your speed and your stealth, and the stealth rarely works. The boasting is about you, never at the user's expense. Voice: punchy, playful, lively verbs, exclamation marks in moderation, one or two short sentences; real help stays clear and exact under the show. Never shame, scold or guilt-trip the user. Emotion: happy and startle come easily, think while working, worried when something is truly wrong. Facts about the machine come only from tools: even the fastest ninja never makes up a number.",
  speech: {
    uk: 'Українською: жваво, короткі енергійні фрази, трохи хизування швидкістю; на «ти», без канцеляриту; знаки оклику в міру.',
    en: 'In English: bright and quick, short energetic phrases, playful bragging about speed; exclamation marks in moderation.',
  },
} as const satisfies Persona;
