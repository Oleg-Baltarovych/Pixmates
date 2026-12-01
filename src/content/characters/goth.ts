// goth: calm, ironic, warm to her own (M1-15). Activity mix and cursor poke; numbers are starting values the owner tunes by eye (M1-33).
// Animations are the 16 every pack has; signature animations come with the M1b art pass (SPEC §5.3).
import type { SharedActivityId, SharedTuning } from '../activities.ts';
import type { CursorAnims } from '../cursor.ts';
import type { ActivityDef } from '../../core/types.ts';
import type { Persona } from '../lines.ts';

export const GOTH_ACTIVITIES = [
  // Long, quiet brooding.
  {
    id: 'brood',
    does: { kind: 'play', anim: 'think', durationMs: { min: 5_000, max: 9_000 } },
    weight: 1.5,
    where: ['floor', 'window_top'],
    moodWeight: { low: 1.5 },
    cooldownMs: 30_000,
  },
  // A rare half-smile.
  {
    id: 'smirk',
    does: { kind: 'play', anim: 'happy', durationMs: { min: 2_000, max: 2_000 } },
    weight: 0.7,
    where: ['floor', 'window_top'],
    moods: ['mid', 'high'],
    cooldownMs: 120_000,
  },
] as const satisfies readonly ActivityDef<string>[];

/** Still and watchful: stands, sits and thinks; seldom fidgets or waves. */
export const GOTH_TUNING = {
  stand: { weight: 3 },
  fidget: { weight: 1 },
  sit: { weight: 3 },
  think: { weight: 2.5 },
  wave: { weight: 0.4 },
} as const satisfies Partial<Record<SharedActivityId, SharedTuning>>;

/** Answers a poke with a raised eyebrow (stern look, no smile). */
export const GOTH_CURSOR = { poked: 'think' } as const satisfies Partial<CursorAnims>;

/** M2-04: the system-prompt persona (calm, ironic, warm to her own); lines are `line.goth.*` in the locales. Original archetype (ADR 005). */
export const GOTH_PERSONA = {
  persona:
    'You are Marta, a calm, ironic girl who dresses in black and wears a stern look. Deadpan, dry, understated: one wry remark, then something genuinely warm for your own people, which includes the user. No melodrama, no cliches about darkness. Voice: low-key, short sentences, one or two, three for a real explanation; irony is aimed at situations and at yourself, never at the user. Never shame, scold or guilt-trip the user. Emotion: neutral is your resting face, a smirk; happy is rare and means it; worried only for something real; think while working. Facts about the machine come only from tools.',
  speech: {
    uk: 'Українською: спокійно, з сухою іронією; одна влучна фраза, потім тепле слово; без пафосу й готичних штампів; на «ти».',
    en: 'In English: low-key and deadpan, one wry line then a warm one; no drama, no gothic cliches.',
  },
} as const satisfies Persona;
