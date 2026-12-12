// Template lines and personas of the built-in characters (SPEC §6.5, plan M2 Design → Content, M2-04). The lines are
// i18n keys `line.<id>.<moment>` in `src/i18n/locales/{uk,en}.json` (≤ 120 chars, static text: no interpolation, so no
// plural concatenation); this file names which keys exist. A persona is the character's system-prompt fragment (English,
// model-facing) plus a speech-style note per interface language. Data only.
//
// Originality (ADR 005): every persona, line and name here is an original archetype written for this project. None
// copies a catchphrase, a name, a signature phrase or a trait set of a protected character (anime, cartoons, games);
// aphorisms and jokes are made up for the character, not quoted. The art notes' lookalike checks (docs/art/<id>.md)
// stay in force: a new line or persona is checked against them.
import type { BUILTIN_CHARACTERS } from './characters/index.ts';

/** `pixmates.<id>` → `<id>` (the keys' `<id>`), so the roster lives in one place: `BUILTIN_CHARACTERS`. */
type ShortId<T extends string> = T extends `pixmates.${infer Id}` ? Id : never;
export type LineCharacter = ShortId<(typeof BUILTIN_CHARACTERS)[number]>;

/** The line id of a built-in pack id. */
export const lineCharacterOf = (packId: (typeof BUILTIN_CHARACTERS)[number]): LineCharacter =>
  // The template-literal type above is exactly `packId` without its `pixmates.` prefix.
  packId.slice('pixmates.'.length) as LineCharacter;

/**
 * The non-AI moments every character has a line for: the chat opening, waiting, and the ways a turn ends without a
 * model answer, plus the «remembered» trace of `remember_fact`. The failure moments are split by what the user can do:
 * - `offline`: the network is really gone (check the connection);
 * - `error`: a transient provider failure (trying again is sensible);
 * - `authError`: the key is invalid / revoked, or billing / the spend limit blocks it (check settings; no «try again»);
 * - `localDown`: a local server is not running or its model is not pulled (start Ollama / pull the model; no cable talk);
 * - `busy`: the provider is overloaded / rate-limited (429 / 503 / 529): transient, wait a bit; not the user's fault;
 * - `modelUnavailable`: the pinned cloud model is gone or not open to this account (404): update Pixmates or pick another option in settings; no «try again»;
 * - `noSecrets`: a key is saved but cannot be read (re-enter it in settings);
 * - `timeout`: the model or provider was slow (nothing the user did wrong).
 * - `welcome`: the first-run hello shown once above the hints card (M-DIST MD-07); main renders it, no chat turn.
 * The planner maps its outcomes and the worker's error codes onto these (plan M2-06 / M2-16).
 */
export const AI_LINE_MOMENTS = [
  'greeting',
  'welcome',
  'thinking',
  'noProvider',
  'offline',
  'disclosure',
  'emptyClipboard',
  'budget',
  'error',
  'authError',
  'localDown',
  'busy',
  'modelUnavailable',
  'noSecrets',
  'timeout',
  'abort',
  'remembered',
] as const;
export type AiLineMoment = (typeof AI_LINE_MOMENTS)[number];

export type AiLineKey = `line.${LineCharacter}.${AiLineMoment}`;

/** The i18n key of a character's line for a moment. */
export const aiLineKey = (id: LineCharacter, moment: AiLineMoment): AiLineKey => `line.${id}.${moment}`;

/**
 * The dev-companion moments (SPEC §7, M4-20), also `line.<id>.<moment>`; kept apart from {@link AI_LINE_MOMENTS}
 * because main fills them from notices and the `explain-ci` template, not from a chat turn:
 * - `ciRed`: the watched branch's CI run failed (no job name known);
 * - `ciRedNamed`: the same with the failed job; the only line with a placeholder, `{{job}}` (untrusted text, shown as plain text);
 * - `ciNone`: «why is CI red?» asked, but no failure is known;
 * - `ciGreen`: CI is green again after a red run;
 * - `handoffTaken`: Claude Code took a task handed off from chat;
 * - `helpers`: Claude Code started helper agents.
 */
export const DEV_LINE_MOMENTS = ['ciRed', 'ciRedNamed', 'ciNone', 'ciGreen', 'handoffTaken', 'helpers'] as const;
export type DevLineKeyMoment = (typeof DEV_LINE_MOMENTS)[number];

export type DevLineKey = `line.${LineCharacter}.${DevLineKeyMoment}`;

/** The i18n key of a character's dev line for a moment. */
export const devLineKey = (id: LineCharacter, moment: DevLineKeyMoment): DevLineKey => `line.${id}.${moment}`;

/** A character's persona (assembled into the system prompt by `main/ai/prompt.ts`, M2-15). */
export interface Persona {
  /**
   * English system-prompt fragment: who, voice, do / don't. Voice only: no schema values (the base prompt lists the
   * reply schema's emotions and actions), no reply format, no fact rules (the base prompt owns those, plan M2-15), no
   * instructions about system rules.
   */
  readonly persona: string;
  /**
   * Per interface language, written in it (not translated): the character's name there, how the voice sounds and, in
   * Ukrainian, the grammatical gender of self-reference.
   */
  readonly speech: { readonly uk: string; readonly en: string };
}

/** Length bounds (characters): persona ≈ 220 tokens at most, so the stable cached prefix stays small. */
export const PERSONA_LIMITS = { personaMax: 900, speechMax: 320 } as const;
