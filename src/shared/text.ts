// Text helpers shared by the reply contract (`reply.ts`) and the untrusted data blocks (`main/ai/untrusted.ts`).
// Pure and zod-free.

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
