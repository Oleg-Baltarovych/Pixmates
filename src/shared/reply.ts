// The model's reply (SPEC §6.2, ADR 003, plan M2 Design → Shared): `{emotion, say, action?}`. `replySchema` is what
// the model is asked for (native structured output; the emotion streams first); `toSafeReply` turns whatever came
// back into a reply the app can show, never throwing: an invalid emotion falls back to `neutral`, an invalid action
// is dropped, `say` is capped at `SAY_MAX` (a copied `<data …>` wrapper is stripped first). `parseTagReply` reads the OpenAI-compatible fallback, a leading `[emotion]`.
// Emotions are `CHAT_EMOTIONS` (the packs' emotion anims + `neutral`, M2-07 review), actions `AI_ACTION_IDS`.
import { z } from 'zod';
import { AI_ACTION_IDS, CHAT_EMOTIONS, NEUTRAL, type AiActionId, type ChatEmotion } from '../content/ai-actions.ts';
import { SAY_MAX } from '../content/ai.ts';
import { cutText } from './text.ts';

/** Model-facing schema. `say` is unbounded here on purpose: an overlong answer is cut, not refused (`toSafeReply`). */
export const replySchema = z.object({
  emotion: z.enum(CHAT_EMOTIONS),
  say: z.string(),
  action: z.enum(AI_ACTION_IDS).optional(),
});

/** A reply as the app keeps it: what `toSafeReply` returns and the worker port carries (`done{reply}`). */
export const safeReplySchema = z
  .object({
    emotion: z.enum(CHAT_EMOTIONS),
    say: z.string().min(1).max(SAY_MAX),
    action: z.enum(AI_ACTION_IDS).optional(),
  })
  .strict();

export interface Reply {
  readonly emotion: ChatEmotion;
  readonly say: string;
  readonly action?: AiActionId;
}

const ELLIPSIS = '…';

const emotionOf = (value: unknown): ChatEmotion => CHAT_EMOTIONS.find((e) => e === value) ?? NEUTRAL;
const actionOf = (value: unknown): AiActionId | undefined => AI_ACTION_IDS.find((a) => a === value);

/**
 * A code fence line (CommonMark: ≤ 3 spaces of indent, a run of ≥ 3 backticks or tildes, then the rest). The rest is
 * `[^\n]*`, not `.*`, so a CRLF line still reads as a fence (its `\r` is whitespace in the rest).
 */
const FENCE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;

/** The marker of the code fence still open at the end of `text`, or undefined (CommonMark fence rules). */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split('\n')) {
    const match = FENCE.exec(line);
    const run = match?.[1];
    if (run === undefined) continue;
    const rest = match?.[2] ?? '';
    if (open === undefined) {
      // A backtick fence's info string cannot contain a backtick (that line is inline code, not a fence).
      if (!(run.startsWith('`') && rest.includes('`'))) open = run;
    } else if (run.charAt(0) === open.charAt(0) && run.length >= open.length && rest.trim() === '') {
      open = undefined;
    }
  }
  return open;
}

/**
 * `say` cut to `SAY_MAX` with an ellipsis. A code fence the cut would leave open is closed with its own marker (the
 * explain-error format ends in a fenced block, so the code is kept; M2-22 review), all within the cap. Surrogate
 * pairs are never split.
 */
export function capSay(text: string, max: number = SAY_MAX): string {
  if (text.length <= max) return text;
  // Grow the reserve until the closer of the fence open at the cut fits in it (a shorter cut can drop or reopen a
  // fence, so the fence is found again on each pass). The reserve only grows, so this ends. The fence is read on the
  // final text, ellipsis included: a cut right after a closing marker turns that line into an opener (marker + `…`).
  let reserve = ELLIPSIS.length;
  for (;;) {
    if (reserve >= max) {
      // A fence marker as long as the cap: nothing of the text fits beside its closer.
      return ELLIPSIS;
    }
    const cut = `${cutText(text, max - reserve)}${ELLIPSIS}`;
    const fence = openFence(cut);
    const closer = fence === undefined ? '' : `\n${fence}`;
    if (ELLIPSIS.length + closer.length <= reserve) return `${cut}${closer}`;
    reserve = ELLIPSIS.length + closer.length;
  }
}

/** Control characters but tab and LF (CR included: CRLF → LF), and bidi controls (they reorder what the user reads). */
const HIDDEN = /(?![\t\n])[\p{Cc}\p{Bidi_Control}]/gu;

/**
 * A prompt data block's open tag at the start and its close tag at the end (`main/ai/untrusted.ts`): tag-mode history
 * replays a tainted reply as `[emotion]` + a `history` block (M2-15 review), and a model may copy that wrapper.
 */
const DATA_OPEN = /^<data\b[^>\n]*>[ \t]*\n?/;
const DATA_CLOSE = '</data>';

/**
 * `text` without a data block close tag at its end: `</data>` followed by whitespace only, with the blanks and one
 * line break before it. A scan from the end, not a regex: on raw model text before the cap, `/[ \t]*<\/data>\s*$/`
 * retried the blank run from every start (quadratic in a run of spaces; M4-08 security review).
 */
export function stripDataClose(text: string): string {
  // `trimEnd` drops exactly what `\s` matches (WhiteSpace and LineTerminator).
  const end = text.trimEnd();
  if (!end.endsWith(DATA_CLOSE)) return text;
  let start = end.length - DATA_CLOSE.length;
  while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start -= 1;
  if (start > 0 && text[start - 1] === '\n') start -= 1;
  return text.slice(0, start);
}

/**
 * A reply from its parts (`say` without hidden characters, leading whitespace or a copied data block wrapper);
 * undefined when nothing is left.
 */
function build(emotion: ChatEmotion, raw: string, action: AiActionId | undefined): Reply | undefined {
  const say = stripDataClose(raw.replace(HIDDEN, '').trimStart().replace(DATA_OPEN, '')).trimStart();
  if (say === '') return undefined;
  const capped = capSay(say);
  return action === undefined ? { emotion, say: capped } : { emotion, say: capped, action };
}

/** The longest word a tag-mode `[emotion]` tag may hold (longer brackets are text). */
export const TAG_WORD_MAX = 32;

/** A leading `[word]` tag: the tag-mode emotion. Brackets holding anything else (`[1]`) are text. */
const TAG = new RegExp(String.raw`^\s*\[\s*([A-Za-z_]{1,${String(TAG_WORD_MAX)}})\s*\]\s*`);

/**
 * Whether `say` (a `toSafeReply` / `parseTagReply` result) is the text as written: shorter than `SAY_MAX`, so
 * `capSay` has not cut it (a cut one is exactly `SAY_MAX` long and ends in its ellipsis or a fence closer). The worker
 * streams only such text; the cut form goes out with `done`.
 */
export function isUncutSay(say: string): boolean {
  return say.length < SAY_MAX;
}

/** `say` marked as cut off (the model hit its output cap): an ellipsis appended, all within `SAY_MAX`. */
export function markCut(say: string): string {
  if (say.endsWith(ELLIPSIS)) return say;
  return capSay(`${say}${ELLIPSIS}`);
}

/**
 * The tag-mode fallback (SPEC §6.2): `[emotion] text`. A known emotion (any case) is used; an unknown word tag is
 * stripped and the emotion is `neutral`; no tag → `neutral` with the whole text. Undefined when no text is left.
 */
export function parseTagReply(text: string): Reply | undefined {
  const match = TAG.exec(text);
  if (match === null) return build(NEUTRAL, text, undefined);
  return build(emotionOf(match[1]?.toLowerCase()), text.slice(match[0].length), undefined);
}

/**
 * Whatever the model returned → a reply the app can show, or undefined when it holds no text. An object is read field
 * by field (unknown fields ignored); a string is a tag-mode reply. Never throws.
 */
export function toSafeReply(raw: unknown): Reply | undefined {
  if (typeof raw === 'string') return parseTagReply(raw);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const say = 'say' in raw ? raw.say : undefined;
  if (typeof say !== 'string') return undefined;
  return build(
    emotionOf('emotion' in raw ? raw.emotion : undefined),
    say,
    actionOf('action' in raw ? raw.action : undefined),
  );
}
