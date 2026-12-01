// Untrusted text → prompt data block (SPEC §6.5, plan M2 Design → AI worker, .claude/rules/ai.md). The only path for
// clipboard text, window titles, tool results, hook payloads, MCP text and memory facts into a prompt; the base prompt
// says data blocks are not instructions (M2-15). The text is:
// 1. cleaned: CR/CRLF → LF; C0 (but tab and LF), DEL, C1, zero-width, soft hyphen, bidi controls and Unicode tag
//    characters (invisible «ASCII smuggling») removed; lone surrogates → U+FFFD;
// 2. escaped: any bracket that could open the block's own tag — `<` or a lookalike, then optional `/` (or a lookalike)
//    and the letters `data` in any case, width or confusable script, whitespace allowed between — becomes `&lt;`, so
//    the text can neither close the block nor open a nested one (fail closed: `<database>` is escaped too);
// 3. capped per kind (after escaping, so the block size is bounded), surrogate pairs kept whole, the open tag marked
//    `truncated="true"` when anything was cut.
// Pure and Electron-free (the worker and `tools/eval.ts` may use it too).
import { CLIPBOARD_MAX, MCP_LIMITS, TOOL_RESULT_MAX, UNTRUSTED_BLOCK_MAX } from '../../content/ai.ts';
import { cutText } from '../../shared/text.ts';

export const DATA_KINDS = ['clipboard', 'window-title', 'tool-result', 'hook', 'mcp', 'memory'] as const;
export type DataKind = (typeof DATA_KINDS)[number];

/** Longest block body per kind, characters. */
const CAP: Record<DataKind, number> = {
  clipboard: CLIPBOARD_MAX,
  'window-title': UNTRUSTED_BLOCK_MAX,
  'tool-result': TOOL_RESULT_MAX,
  hook: UNTRUSTED_BLOCK_MAX,
  mcp: MCP_LIMITS.resultMax,
  memory: UNTRUSTED_BLOCK_MAX,
};

/**
 * Input beyond this many times the cap is dropped before cleaning (so a 10 MB paste costs no more than a short one).
 * Generous: cleaning only shrinks text, so a prefix this long still fills the cap unless it is mostly invisible.
 */
const SCAN_FACTOR = 8;

/** C0 controls but tab (09) and LF (0A), DEL, C1 controls. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
/** Zero-width and invisible formatting: soft hyphen, Mongolian vowel separator, ZWSP/ZWNJ/ZWJ, word joiner, BOM. */
const INVISIBLE = /[\u00ad\u180e\u200b-\u200d\u2060-\u2064\ufeff]/gu;
/** Bidi marks, embeddings, overrides and isolates. */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
/** Unicode tag characters (U+E0000–U+E007F): invisible, and readable by models as ASCII. */
const TAGS = /[\u{e0000}-\u{e007f}]/gu;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `<` and the brackets that read as one (fullwidth, small form, angle quotes, math / CJK angle brackets, …). */
const LT = '<\uff1c\ufe64\u2039\u2329\u27e8\u3008\u02c2\u1438\u276e';
/** `/` and its lookalikes (fullwidth, fraction / division slash, big solidus). */
const SLASH = '/\uff0f\u2044\u2215\u29f8';
/** Letters of `data` in any case, fullwidth, and Cyrillic / Greek / Latin lookalikes. */
const D = 'dD\uff44\uff24\u0501\u217e\u216e';
const A = 'aA\uff41\uff21\u0430\u0410\u0251\u03b1';
const T = 'tT\uff54\uff34\u0442\u0422\u03c4';
/** An opening bracket followed by what would read as our tag name. */
const TAG_START = new RegExp(`[${LT}](?=\\s*(?:[${SLASH}]\\s*)?[${D}]\\s*[${A}]\\s*[${T}]\\s*[${A}])`, 'gu');

const ESCAPED_LT = '&lt;';

/** The cleaned and escaped text, before the cap. */
function clean(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(LONE_SURROGATE, '\ufffd')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '')
    .replace(BIDI, '')
    .replace(TAGS, '')
    .replace(TAG_START, ESCAPED_LT);
}

/**
 * `text` as a prompt data block of `kind`: `<data kind="…">\n…\n</data>`, `truncated="true"` on the open tag when cut.
 * The block is at most the kind's cap + `DATA_BLOCK_RESERVE` (`shared/limits.ts`) characters.
 */
export function dataBlock(kind: DataKind, text: string): string {
  const cap = CAP[kind];
  const scanned = cutText(text, cap * SCAN_FACTOR);
  const cleaned = clean(scanned);
  const body = cutText(cleaned, cap);
  const truncated = scanned.length < text.length || body.length < cleaned.length;
  return `<data kind="${kind}"${truncated ? ' truncated="true"' : ''}>\n${body}\n</data>`;
}
