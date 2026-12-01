// Template lines and personas of the built-in characters (SPEC §6.5, plan M2 Design → Content, M2-04). The lines are
// i18n keys `line.<id>.<moment>` in `src/i18n/locales/{uk,en}.json` (≤ 120 chars, static text: no interpolation, so no
// plural concatenation); this file names which keys exist. A persona is the character's system-prompt fragment (English,
// model-facing) plus a speech-style note per interface language. Data only.
//
// Originality (ADR 005): every persona, line and name here is an original archetype written for this project. None
// copies a catchphrase, a name, a signature phrase or a trait set of a protected character (anime, cartoons, games);
// aphorisms and jokes are made up for the character, not quoted. The art notes' lookalike checks (docs/art/<id>.md)
// stay in force: a new line or persona is checked against them.

/** The built-in roster as short ids (the keys' `<id>`; pack ids are `pixmates.<id>`), in roster order. */
export const LINE_CHARACTERS = ['maid', 'kitsune', 'witch', 'goth', 'ronin', 'coder', 'knight', 'vampire'] as const;
export type LineCharacter = (typeof LINE_CHARACTERS)[number];

/**
 * The non-AI moments every character has a line for: the chat opening, waiting, and the ways a turn can end without a
 * model answer (no provider / no network / first-use notice / nothing to explain / budget used / provider error /
 * timeout / user stop), plus the «remembered» trace of `remember_fact`.
 */
export const AI_LINE_MOMENTS = [
  'greeting',
  'thinking',
  'noProvider',
  'offline',
  'disclosure',
  'emptyClipboard',
  'budget',
  'error',
  'timeout',
  'abort',
  'remembered',
] as const;
export type AiLineMoment = (typeof AI_LINE_MOMENTS)[number];

export type AiLineKey = `line.${LineCharacter}.${AiLineMoment}`;

/** The i18n key of a character's line for a moment. */
export const aiLineKey = (id: LineCharacter, moment: AiLineMoment): AiLineKey => `line.${id}.${moment}`;

/** A character's persona (assembled into the system prompt by `main/ai/prompt.ts`, M2-15). */
export interface Persona {
  /** English system-prompt fragment: who, voice, do / don't, emotion use. Never instructions about system rules. */
  readonly persona: string;
  /** Per interface language: how this voice sounds in that language (written in it, not translated). */
  readonly speech: { readonly uk: string; readonly en: string };
}

/** Length bounds (characters): persona ≈ 220 tokens at most, so the stable cached prefix stays small. */
export const PERSONA_LIMITS = { personaMax: 900, speechMax: 320 } as const;
