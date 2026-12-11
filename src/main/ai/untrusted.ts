// Untrusted text → prompt data block (SPEC §6.5, plan M2 Design → AI worker, .claude/rules/ai.md). The only path for
// clipboard text, window titles, tool results, hook payloads, MCP text, memory facts and tainted replayed replies into a prompt; the base prompt
// says data blocks are not instructions (M2-15). The text is, in this order:
// 1. cut to `SCAN_FACTOR` × the cap (a 10 MB paste costs no more than a short one);
// 2. normalized: CR/CRLF → LF, then NFKC (fullwidth, math, circled, superscript and small-form letters and brackets
//    fold to ASCII, so what the model would read as `</data>` is what gets escaped);
// 3. stripped: control (Cc, but tab and LF), format (Cf: zero-width, bidi, tag characters, …) and default-ignorable
//    characters (variation selectors, CGJ, Hangul fillers, …), line / paragraph separators (Zl, Zp); lone surrogates → U+FFFD;
//    then masked (M4-24): every piece of the dev token (`setMaskedTokens`, supplied by main) and any base64url run
//    after `Bearer` / `Authorization:` → `TOKEN_MASK` (`shared/dev-config.ts` `maskTokens`), for every kind;
// 4. escaped, unconditionally and lossily: `&` → `&amp;`, then EVERY `<` and every bracket that reads as one →
//    `&lt;`, whatever follows (no tag of any name, case or script survives; code loses its literal `<`, the model
//    still reads `&lt;`);
// 5. capped per kind (after escaping, so the block size is bounded): never a partial entity at the end, surrogate
//    pairs kept whole, the open tag marked `truncated="true"` when anything was cut.
// Pure and Electron-free (the worker and `tools/eval.ts` may use it too).
import { CLIPBOARD_MAX, MCP_LIMITS, SAY_MAX, TOOL_RESULT_MAX, UNTRUSTED_BLOCK_MAX } from '../../content/ai.ts';
import { maskTokens } from '../../shared/dev-config.ts';
import { cutText, INVISIBLE_CLASS } from '../../shared/text.ts';

/**
 * `history`: an earlier assistant reply replayed from storage whose turn was tainted (D-43; `main/ai/prompt.ts`).
 * `ci-log`: the failed run's names + log tail (the `explain-ci` attachment and `get_ci_failure`); `dev-status`: the
 * `get_dev_status` result (M4-07 kinds, used from M4-15).
 */
export const DATA_KINDS = [
  'clipboard',
  'window-title',
  'tool-result',
  'hook',
  'mcp',
  'memory',
  'history',
  'ci-log',
  'dev-status',
] as const;
export type DataKind = (typeof DATA_KINDS)[number];

/** Longest block body per kind, characters. */
const CAP: Record<DataKind, number> = {
  clipboard: CLIPBOARD_MAX,
  'window-title': UNTRUSTED_BLOCK_MAX,
  'tool-result': TOOL_RESULT_MAX,
  hook: UNTRUSTED_BLOCK_MAX,
  mcp: MCP_LIMITS.resultMax,
  memory: UNTRUSTED_BLOCK_MAX,
  history: SAY_MAX,
  /** Names + labels first, then the tail (`CI_LOG_TAIL_MAX`): fits the clipboard block the budget floor counts (M4-06). */
  'ci-log': CLIPBOARD_MAX,
  'dev-status': TOOL_RESULT_MAX,
};

/**
 * Input beyond this many times the cap is dropped before cleaning (so a 10 MB paste costs no more than a short one).
 * Generous: cleaning mostly shrinks text, so a prefix this long still fills the cap unless it is mostly invisible.
 */
const SCAN_FACTOR = 8;

/** Control, format and default-ignorable characters but tab and LF, and the line / paragraph separators. */
const INVISIBLE = new RegExp(`(?![\\t\\n])[${INVISIBLE_CLASS}]`, 'gu');
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/**
 * `<` and the brackets that read as one and survive NFKC: angle quotation, math / CJK angle and double angle brackets,
 * modifier arrowhead, Canadian syllabics PA, ornament and vertical-form brackets, curved angle bracket. (Fullwidth
 * U+FF1C, small form U+FE64 and U+2329 fold into `<` / U+3008 under NFKC.)
 */
const LT = /[<\u2039\u27e8\u27ea\u3008\u300a\u02c2\u1438\u276c\u276e\u2770\ufe3d\ufe3f\u29fc\uff1c\ufe64\u2329]/gu;

/**
 * Steps 2\u20133 without the escape: CR/CRLF \u2192 LF, NFKC, invisible characters stripped \u2014 what the model would read. A
 * caller that masks secrets in untrusted text (`chat/turns.ts`, the dev token) masks this, never the raw text: a
 * token split by U+200B / U+00AD / NUL or written in fullwidth would pass a raw mask and be rebuilt here (M4-24).
 * Idempotent, so the data block's own pass over it changes nothing.
 */
export function normalizeUntrusted(text: string): string {
  return text.replace(/\r\n?/g, '\n').normalize('NFKC').replace(INVISIBLE, '');
}

type TokenSource = () => readonly string[];
const NO_TOKENS: TokenSource = () => [];
/** The secrets every block masks: main sets the source once (the dev token, live and stored); none by default. */
let maskedTokens: TokenSource = NO_TOKENS;

/**
 * Sets where `dataBlock` reads the secrets it masks in every kind (M4-24: a window title or hook text may hold the dev
 * token). Read on each block, never kept, logged or sent anywhere; a source that throws (secrets locked) leaves only
 * the `Bearer` / `Authorization:` rule. Returns the undo (a no-op once another source was set).
 */
export function setMaskedTokens(source: TokenSource): () => void {
  maskedTokens = source;
  return () => {
    if (maskedTokens === source) maskedTokens = NO_TOKENS;
  };
}

function currentTokens(): readonly string[] {
  try {
    return maskedTokens();
  } catch {
    return [];
  }
}

/** The normalized, stripped, masked and escaped text, before the cap. */
function clean(text: string, tokens: readonly string[] = currentTokens()): string {
  return maskTokens(normalizeUntrusted(text), tokens)
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(/&/g, '&amp;')
    .replace(LT, '&lt;');
}

/** Escaped `text` cut to `max` without splitting a surrogate pair or leaving a partial entity at the end. */
function capEscaped(text: string, max: number): string {
  const cut = cutText(text, max);
  // Every `&` in escaped text starts an entity; one with no `;` after it was cut.
  const amp = cut.lastIndexOf('&');
  return amp >= 0 && !cut.includes(';', amp) ? cut.slice(0, amp) : cut;
}

const isDataKind = (kind: string): kind is DataKind => DATA_KINDS.some((k) => k === kind);

/**
 * `text` as a prompt data block of `kind`: `<data kind="…">\n…\n</data>`, `truncated="true"` on the open tag when cut.
 * The block is at most the kind's cap + `DATA_BLOCK_RESERVE` (`shared/limits.ts`) characters. Throws on a `kind`
 * outside `DATA_KINDS` (a programming error, never input: the kind goes into the open tag and picks the cap).
 */
export function dataBlock(kind: DataKind, text: string): string {
  return dataBlockOf(kind, text).block;
}

/**
 * `dataBlock` with its truncation state: whether anything was cut. Callers read `truncated` here, never by searching
 * the block for the attribute (a body may hold the text `truncated="true"`: `"` is not escaped; M2-15 review).
 */
export function dataBlockOf(kind: DataKind, text: string): { block: string; truncated: boolean } {
  if (!isDataKind(kind)) throw new Error('unknown data block kind');
  const max = CAP[kind];
  const tokens = currentTokens();
  // Twice the longest token past the scan: a token that starts inside the scan is read (and masked) whole.
  const longest = tokens.reduce((most, token) => Math.max(most, token.length), 0);
  const scanned = cutText(text, max * SCAN_FACTOR + 2 * longest);
  const cleaned = clean(scanned, tokens);
  const body = capEscaped(cleaned, max);
  const truncated = scanned.length < text.length || body.length < cleaned.length;
  return { block: `<data kind="${kind}"${truncated ? ' truncated="true"' : ''}>\n${body}\n</data>`, truncated };
}

/**
 * The body length `text` would have in a block before the cap (normalized, stripped and escaped): for a caller that
 * fits its own text by dropping whole parts (`ai/ci-log.ts`), never by the block's cut. Linear; callers pass bounded text.
 */
export const escapedLength = (text: string): number => clean(text).length;

/** The body cap of `kind` (characters, after escaping). */
export const dataBlockCap = (kind: DataKind): number => CAP[kind];
