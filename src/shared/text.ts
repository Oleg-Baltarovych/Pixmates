// Text helpers shared by the reply contract (`reply.ts`) and the untrusted data blocks (`main/ai/untrusted.ts`).
// Pure and zod-free.

/**
 * Characters that must never reach a prompt or a UI label unseen: control (Cc), format (Cf: zero-width, bidi, tags),
 * default-ignorable (variation selectors, CGJ, Hangul fillers, …) and the line / paragraph separators. A regex class
 * body for the `u` flag, shared by `main/ai/untrusted.ts` (keeps tab and LF) and `main/sensors/system.ts` (keeps none).
 */
export const INVISIBLE_CLASS = '\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\p{Zl}\\p{Zp}';

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * `text` cut to at most `max` UTF-16 units without splitting a surrogate pair (a lone half is not valid UTF-8 and
 * renders as U+FFFD). `max` ≤ 0 → ''.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

const INVISIBLE_ALL = new RegExp(`[${INVISIBLE_CLASS}]`, 'gu');

/**
 * A memory fact's text as it is stored (M2-13 review): NFC, every whitespace run (tab and line breaks included) → one
 * space, invisible characters (`INVISIBLE_CLASS`) removed, trimmed. The `remember_fact` args schema
 * (`shared/tools.ts`) and the DB write (`main/storage/db.ts`) both apply it, so no hidden text reaches memory. Every
 * regex here matches a run or one character and never backtracks: linear in the input.
 */
export function cleanFactText(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').replace(INVISIBLE_ALL, '').replace(/ {2,}/gu, ' ').trim();
}

const INVISIBLE_BUT_TAB_LF = new RegExp(`(?![\t\n])[${INVISIBLE_CLASS}]`, 'gu');

/**
 * Multi-line text as a handoff body keeps it (M4-07, `draft_handoff`): NFC, CR / CRLF → LF, invisible characters
 * (`INVISIBLE_CLASS`) removed but tab and LF, trailing spaces on each line and blank lines at both ends dropped. What
 * the user sees on the draft card is exactly what Claude Code gets: no hidden text rides along. Linear in the input;
 * wire schemas still cap the raw length before calling it (`cleanedText`, `shared/tools.ts`).
 */
export function cleanBlockText(text: string): string {
  // Linear by construction (M4-07 security review): end-anchored regexes like `/[^\S\n]+$/gmu` backtrack O(N²) on a
  // whitespace run before a non-space, so each line is trimmed with `trimEnd` (the same whitespace set as `\s`; the
  // tabs and spaces that indent a line stay) and blank lines are dropped from both ends with index loops.
  const lines = text
    .normalize('NFC')
    .replace(/\r\n?/gu, '\n')
    .replace(INVISIBLE_BUT_TAB_LF, '')
    .split('\n')
    .map((line) => line.trimEnd());
  let first = 0;
  while (first < lines.length && lines[first] === '') first += 1;
  let end = lines.length;
  while (end > first && lines[end - 1] === '') end -= 1;
  return lines.slice(first, end).join('\n');
}
