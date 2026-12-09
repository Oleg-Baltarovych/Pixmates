// The CI log pipeline (ADR 019 §4; split out of `git-ci.ts` at M4-24): the `gh run view --log-failed` bytes → the
// untrusted text M4-15 attaches as `dataBlock('ci-log')`.
import { CI_LOG_OSC_MAX, CI_LOG_TAIL_MAX } from '../../content/dev.ts';
import { cleanBlockText } from '../../shared/text.ts';

/**
 * ANSI OSC, 7-bit (`ESC ]`) or C1 (U+009D), ended by BEL, `ESC \` or C1 ST (U+009C), or unterminated up to the next
 * ESC / BEL / ST / line break; the body is capped at `CI_LOG_OSC_MAX` so an unterminated one cannot hide the rest of
 * the log. Linear: the body excludes every terminator and is bounded.
 */
const ANSI_OSC = new RegExp(
  `(?:\u001b\\]|\u009d)[^\u0007\u001b\u009c\n]{0,${String(CI_LOG_OSC_MAX)}}(?:\u0007|\u001b\\\\|\u009c)?`,
  'gu',
);
/** ANSI CSI (`ESC [` params, intermediates, final) and its one-byte C1 form. Disjoint classes: linear. */
const ANSI_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu;
/** Any other escape (`ESC` intermediates final: charset selection, keypad modes, …). */
const ANSI_OTHER = /\u001b[ -/]*[0-~]/gu;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

/**
 * The last `max` characters of `text` starting on a line boundary; a last line longer than `max` keeps its own last
 * `max` characters (never starting on the second half of a surrogate pair).
 */
export function tailOnLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const newline = cut.indexOf('\n');
  if (newline !== -1 && newline < cut.length - 1) return cut.slice(newline + 1);
  const first = cut.charCodeAt(0);
  return first >= LOW_SURROGATE_MIN && first <= LOW_SURROGATE_MAX ? cut.slice(1) : cut;
}

/**
 * The `--log-failed` bytes as the text M4-15 attaches: UTF-8 decoded lossily (the kept tail may start inside a
 * character) → ANSI OSC / CSI / other escapes removed → `cleanBlockText` (NFC, CRLF → LF, every Cc / Cf / invisible
 * character but LF and tab removed, blank edge lines dropped) → the last `CI_LOG_TAIL_MAX` characters on a line
 * boundary. Linear in the input (≤ `CI_LOG_READ_MAX` bytes).
 */
export function ciLogTail(bytes: Uint8Array, max: number = CI_LOG_TAIL_MAX): string {
  const decoded = new TextDecoder('utf-8').decode(bytes);
  const plain = decoded.replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(ANSI_OTHER, '');
  return tailOnLine(cleanBlockText(plain), max);
}
