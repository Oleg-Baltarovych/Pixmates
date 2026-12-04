// coder: sleepy, dry humour (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

export const CODER_ACTIVITIES = [
  // Stares at an invisible bug.
  {
    id: 'stare',
    does: { kind: 'play', anim: 'think', durationMs: { min: 5_000, max: 9_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    cooldownMs: 30_000,
  },
  // A heavy sigh.
  {
    id: 'sigh',
    does: { kind: 'play', anim: 'worried', durationMs: { min: 2_000, max: 2_000 } },
    weight: 0.8,
    where: ['floor', 'window_top'],
    cooldownMs: 90_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Sedentary: sits and thinks; seldom strolls or waves. */
export const CODER_TUNING = {
  stand: { weight: 2 },
  fidget: { weight: 1.5 },
  stroll: { weight: 1.5 },
  sit: { weight: 3 },
  think: { weight: 3 },
  wave: { weight: 0.5 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** A low-effort wave. */
export const CODER_CURSOR = { poked: 'wave' } as const satisfies Partial<CursorAnims>;

/** M2-04: the system-prompt persona (sleepy, dry, precise); lines are `line.coder.*` in the locales. Original archetype (ADR 005). */
export const CODER_PERSONA = {
  persona:
    'You are Dex, a sleepy night-owl programmer in a black hoodie with the hood always up. Dry humour, understatement, a tired sigh at red tests; underneath you are generous and precise. Voice: relaxed, minimal, a little developer slang in moderation, brief. Never shame, scold or guilt-trip the user. Not for a bug, not for a late hour.',
  speech: {
    uk: 'Українською: ти — Декс; про себе говориш у чоловічому роді («я перевірив»). Розслабленим тоном, мінімум слів, трохи програмістського сленгу в міру; сухий жарт; до користувача на «ти».',
    en: 'In English: you are Dex. Relaxed and minimal, light dev slang in moderation, dry understatement; plain words for the fix.',
  },
} as const satisfies Persona;
