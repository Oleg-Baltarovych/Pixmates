// The chat bubble's own Markdown subset (plan M2-22, rules/ui.md): paragraphs with line breaks, `#` headings (shown
// as a bold line), bullet / numbered lists (nested up to `MD_DEPTH_MAX`), fenced code blocks with an optional language
// label, **bold**, *italic*, `inline code`, `[label](url)` links and bare `https://` URLs. Nothing else: no raw HTML,
// no images (`![alt](src)` stays text), no tables, no entities. The parser builds a tree of plain strings only; the
// page renders every string as a text node (React escapes it) and decides per link whether it may open (only
// `https` hosts on main's allow-list, `links.ts`; main checks again). Pure and deterministic. Its cost is bounded by
// the input bound, not linear: `parseMarkdown` reads at most `MD_INPUT_MAX` characters (the tail is dropped), and an
// emphasis opener or a backtick run that never closes scans to the end of its paragraph, so the worst case is
// quadratic in that bound (times `INLINE_DEPTH_MAX`): a few milliseconds.
//
// Fenced code blocks are numbered in document order (`index`): `chat:copy{block}` copies `codeBlocks(text)[block]`
// from the stored text, so the page's copy button and main's copy use this one parser. An unterminated fence
// (streaming, a cut) is an open block (`closed: false`) running to the end of its container.
import { SAY_MAX } from '../content/ai.ts';
import { cutText } from './text.ts';

export type MdInline =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'break' }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'strong'; readonly children: readonly MdInline[] }
  | { readonly kind: 'em'; readonly children: readonly MdInline[] }
  /** A link as written; whether it opens is the page's call (`externalUrl`). */
  | { readonly kind: 'link'; readonly url: string; readonly children: readonly MdInline[] };

export type MdBlock =
  | { readonly kind: 'paragraph'; readonly inlines: readonly MdInline[] }
  | { readonly kind: 'heading'; readonly inlines: readonly MdInline[] }
  | {
      readonly kind: 'code';
      /** The info string's first word (≤ `MD_LANG_MAX`), or null. */
      readonly lang: string | null;
      readonly text: string;
      /** The block's place among the text's fenced blocks (`chat:copy{block}`). */
      readonly index: number;
      /** False: no closing fence yet (a streaming preview or a cut reply). */
      readonly closed: boolean;
    }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      /** The first item's number (1 for bullets). */
      readonly start: number;
      readonly items: readonly (readonly MdBlock[])[];
    };

/** The most text `parseMarkdown` reads: a reply's bubble view (`SAY_MAX`); anything longer is cut first. */
export const MD_INPUT_MAX = SAY_MAX;
/** Lists nested deeper than this are read as text. */
export const MD_DEPTH_MAX = 4;
/** Emphasis / link nesting deeper than this is read as text. */
const INLINE_DEPTH_MAX = 8;
/** The longest language label shown on a code block. */
export const MD_LANG_MAX = 24;

/** A code fence line (CommonMark): ≤ 3 spaces, a run of ≥ 3 backticks or tildes, then the info string. */
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/** An ATX heading's opener: ≤ 3 spaces, 1–6 `#`, blanks. Its content and optional closing `#`s: `headingOf`. */
const HEADING_OPEN = /^ {0,3}#{1,6}[ \t]+/;
/** What `.` does not match: a heading line holding one is text. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t';

/**
 * A heading line's content (closing `#` run and blanks dropped), or undefined when the line is not a heading. Scans
 * from the end instead of `/(.*?)(?:[ \t]+#+)?[ \t]*$/`, which retried the lazy content at every length (cubic on a
 * blank run before a line terminator; M4-08 security review).
 */
export function headingOf(line: string): string | undefined {
  const open = HEADING_OPEN.exec(line);
  if (open === null || LINE_TERMINATOR.test(line)) return undefined;
  const from = open[0].length;
  let end = line.length;
  while (end > from && isBlank(line[end - 1])) end -= 1;
  let hashes = end;
  while (hashes > from && line[hashes - 1] === '#') hashes -= 1;
  // A closing run needs a blank before it, inside the content (`# #` is a heading of `#`).
  if (hashes < end && hashes > from && isBlank(line[hashes - 1])) {
    end = hashes;
    while (end > from && isBlank(line[end - 1])) end -= 1;
  }
  return line.slice(from, end);
}
/** A list item: indent, marker (bullet or `1.` / `1)`), spaces, content (a bare marker is text). */
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +)(\S.*)$/;
const BLANK = /^[ \t]*$/;

interface Fence {
  readonly indent: number;
  readonly run: string;
  readonly info: string;
}

function fenceOf(line: string): Fence | undefined {
  const match = FENCE.exec(line);
  if (match === null) return undefined;
  const [, indent = '', run = '', info = ''] = match;
  // A backtick fence's info string cannot hold a backtick (that line is inline code, not a fence).
  if (run.startsWith('`') && info.includes('`')) return undefined;
  return { indent: indent.length, run, info };
}

function closesFence(line: string, open: Fence): boolean {
  const fence = fenceOf(line);
  return (
    fence !== undefined &&
    fence.run.charAt(0) === open.run.charAt(0) &&
    fence.run.length >= open.run.length &&
    fence.info.trim() === ''
  );
}

interface ListItem {
  readonly ordered: boolean;
  readonly number: number;
  /** Columns before the item's content: lines indented this far belong to it. */
  readonly contentIndent: number;
  readonly first: string;
}

function itemOf(line: string): ListItem | undefined {
  const match = ITEM.exec(line);
  if (match === null) return undefined;
  const [, indent = '', marker = '', spaces = '', first = ''] = match;
  const ordered = /\d/.test(marker);
  // More than 4 spaces after the marker: the content starts one space in (CommonMark).
  const gap = spaces.length > 4 ? 1 : spaces.length;
  return {
    ordered,
    number: ordered ? Number.parseInt(marker, 10) : 1,
    contentIndent: indent.length + marker.length + gap,
    first: spaces.length > 4 ? `${spaces.slice(1)}${first}` : first,
  };
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** `line` without up to `n` leading spaces. */
const dedent = (line: string, n: number): string => line.slice(Math.min(n, indentOf(line)));

interface Ctx {
  codeIndex: number;
}

function parseBlocks(lines: readonly string[], depth: number, ctx: Ctx): MdBlock[] {
  const blocks: MdBlock[] = [];
  const listsOn = depth < MD_DEPTH_MAX;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (BLANK.test(line)) {
      i += 1;
      continue;
    }
    const fence = fenceOf(line);
    if (fence !== undefined) {
      const body: string[] = [];
      let closed = false;
      for (i += 1; i < lines.length; i += 1) {
        const next = lines[i] ?? '';
        if (closesFence(next, fence)) {
          closed = true;
          i += 1;
          break;
        }
        body.push(dedent(next, fence.indent));
      }
      const word = fence.info.trim().split(/\s+/)[0] ?? '';
      blocks.push({
        kind: 'code',
        lang: word === '' ? null : cutText(word, MD_LANG_MAX),
        text: body.join('\n'),
        index: ctx.codeIndex++,
        closed,
      });
      continue;
    }
    const heading = headingOf(line);
    if (heading !== undefined) {
      blocks.push({ kind: 'heading', inlines: parseInline(heading) });
      i += 1;
      continue;
    }
    const item = listsOn ? itemOf(line) : undefined;
    if (item !== undefined) {
      const [list, next] = parseList(lines, i, item, depth, ctx);
      blocks.push(list);
      i = next;
      continue;
    }
    // A paragraph: up to a blank line or the start of another block.
    const para: string[] = [];
    for (; i < lines.length; i += 1) {
      const next = lines[i] ?? '';
      if (para.length > 0 && startsBlock(next, listsOn)) break;
      if (BLANK.test(next)) break;
      para.push(next.trim());
    }
    blocks.push({ kind: 'paragraph', inlines: parseInline(para.join('\n')) });
  }
  return blocks;
}

const startsBlock = (line: string, listsOn: boolean): boolean =>
  BLANK.test(line) ||
  fenceOf(line) !== undefined ||
  headingOf(line) !== undefined ||
  (listsOn && itemOf(line) !== undefined);

/** A list starting at `lines[start]` (an item of its kind); returns it and the index of the first line after it. */
function parseList(
  lines: readonly string[],
  start: number,
  firstItem: ListItem,
  depth: number,
  ctx: Ctx,
): [MdBlock, number] {
  const items: MdBlock[][] = [];
  let item: ListItem | undefined = firstItem;
  let i = start;
  while (item !== undefined) {
    const own: string[] = [item.first];
    // Lines indented at least this far (or to the content) stay in the item; a fence keeps them until it closes.
    const keep = Math.min(item.contentIndent, 2);
    let open: Fence | undefined = fenceOf(item.first);
    let next: ListItem | undefined;
    for (i += 1; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (open !== undefined) {
        const inner = dedent(line, item.contentIndent);
        own.push(inner);
        if (closesFence(inner, open)) open = undefined;
        continue;
      }
      if (BLANK.test(line)) {
        // A run of blank lines, decided once: the list goes on only if an indented line or another item of its kind
        // follows.
        let j = i + 1;
        while (j < lines.length && BLANK.test(lines[j] ?? '')) j += 1;
        const after = lines[j];
        if (after === undefined) break;
        const sibling = itemOf(after);
        if (indentOf(after) >= item.contentIndent || (sibling !== undefined && sibling.ordered === item.ordered)) {
          for (; i < j; i += 1) own.push('');
          i -= 1; // the loop's step lands on `after`
          continue;
        }
        break;
      }
      const sibling = itemOf(line);
      if (sibling !== undefined && indentOf(line) < item.contentIndent) {
        if (sibling.ordered === item.ordered) next = sibling;
        break;
      }
      if (indentOf(line) < keep) break;
      const inner = dedent(line, item.contentIndent);
      own.push(inner);
      open = fenceOf(inner);
    }
    items.push(parseBlocks(own, depth + 1, ctx));
    item = next;
  }
  return [{ kind: 'list', ordered: firstItem.ordered, start: firstItem.number, items }, i];
}

// --- inline ---

const PUNCT = /[!-/:-@[-`{-~]/;
/** Line terminators (and a run of them) inside a value that must stay on its line. */
const LINE_BREAKS = /[\n\r\u2028\u2029]+/gu;
/** `PUNCT`, every match. */
const PUNCT_ALL = /[!-/:-@[-`{-~]/gu;

/**
 * `text` as literal inline text of this subset: every ASCII punctuation character backslash-escaped (the parser drops
 * the backslash, so the text reads the same) and line breaks folded to a space (no heading, list or fence can start).
 * For names someone else chose inserted into a reply main writes (CI job / step names, M4-15 ai review): no emphasis,
 * code span, link or bare URL can form. Linear.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(LINE_BREAKS, ' ').replace(PUNCT_ALL, '\\$&');
}

/** What a bare URL may follow: a line start, whitespace or an opening parenthesis (not `src="https…`). */
const AUTOLINK_AFTER = /[\s(]/;
/** A bare `https://` URL; trailing sentence punctuation is not part of it. */
const BARE_URL = /https:\/\/[^\s<>()[\]{}"'`]+/y;
/** Sentence punctuation a bare URL does not end in. */
const URL_TRAILING = new Set('.,;:!?*_~');

/**
 * `url` without its trailing sentence punctuation. A scan from the end: `/[.,;:!?*_~]+$/` retried the run from every
 * start (quadratic in a run of dots; M4-08 security review).
 */
export function trimUrlEnd(url: string): string {
  let end = url.length;
  while (end > 0 && URL_TRAILING.has(url.charAt(end - 1))) end -= 1;
  return url.slice(0, end);
}
/** `(url)` after a link label: no spaces; one level of balanced parentheses (`…/Foo_(bar)`). */
const LINK_TARGET = /\(([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)\)/y;

/** A sticky (`/y`) `pattern`'s match starting exactly at `src[at]`, without copying `src`. */
function matchAt(pattern: RegExp, src: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(src);
}

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);

/** The length of the run of `ch` starting at `at`. */
function runAt(src: string, at: number, ch: string): number {
  let n = 0;
  while (src[at + n] === ch) n += 1;
  return n;
}

/** Where the code span opened by a run of `n` backticks at `at` closes (the closing run's index), or -1. */
function codeClose(src: string, at: number, n: number): number {
  let i = at + n;
  while (i < src.length) {
    const found = src.indexOf('`', i);
    if (found < 0) return -1;
    const run = runAt(src, found, '`');
    if (run === n) return found;
    i = found + run;
  }
  return -1;
}

/**
 * The index of the `*` run that closes an emphasis of `width` (1 = em, 2 = strong) opened before `from`, or -1. Code
 * spans and escapes are skipped; a closer is not preceded by whitespace. In a longer run the closer is its last
 * `width` stars (`**a *b***`: em closes inside, strong at the end).
 */
function emphasisClose(src: string, from: number, width: 1 | 2): number {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const run = runAt(src, i, '`');
      const close = codeClose(src, i, run);
      i = close < 0 ? i + run : close + run;
      continue;
    }
    if (ch === '*') {
      const run = runAt(src, i, '*');
      const at = i + run - width;
      const fits = width === 2 ? run >= 2 : run === 1 || run === 3;
      if (fits && at > from && !isSpace(src[i - 1])) return at;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** The index of the `]` that ends a link label opened at `at` (no brackets inside), or -1. */
function labelClose(src: string, at: number): number {
  for (let i = at + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') i += 1;
    else if (ch === '[' || ch === '\n') return -1;
    else if (ch === ']') return i;
  }
  return -1;
}

/** Inline content of `src`; `links` false inside a link label (no link in a link). */
export function parseInline(src: string, links = true, depth = 0): MdInline[] {
  const out: MdInline[] = [];
  let text = '';
  const flush = (): void => {
    if (text !== '') out.push({ kind: 'text', text });
    text = '';
  };
  const push = (node: MdInline): void => {
    flush();
    out.push(node);
  };
  const deeper = depth < INLINE_DEPTH_MAX;
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === '\\' && PUNCT.test(src.charAt(i + 1))) {
      text += src.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === '\n') {
      push({ kind: 'break' });
      i += 1;
      continue;
    }
    if (ch === '`') {
      const run = runAt(src, i, '`');
      const close = codeClose(src, i, run);
      if (close < 0) {
        text += src.slice(i, i + run);
        i += run;
        continue;
      }
      let body = src.slice(i + run, close).replace(/\n/g, ' ');
      if (body.length > 1 && body.startsWith(' ') && body.endsWith(' ') && body.trim() !== '') body = body.slice(1, -1);
      push({ kind: 'code', text: body });
      i = close + run;
      continue;
    }
    if (ch === '!' && src[i + 1] === '[') {
      // An image is never shown: its whole source stays text (no link to its target either).
      const close = labelClose(src, i + 1);
      const target = close < 0 ? null : matchAt(LINK_TARGET, src, close + 1);
      if (target !== null) {
        const end = close + 1 + target[0].length;
        text += src.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '[' && links && deeper) {
      const close = labelClose(src, i);
      const target = close < 0 ? null : matchAt(LINK_TARGET, src, close + 1);
      if (target !== null && close > i + 1) {
        push({ kind: 'link', url: target[1] ?? '', children: parseInline(src.slice(i + 1, close), false, depth + 1) });
        i = close + 1 + target[0].length;
        continue;
      }
    }
    if (ch === '*') {
      const run = runAt(src, i, '*');
      const width: 1 | 2 = run >= 2 ? 2 : 1;
      const after = src[i + width];
      if (deeper && !isSpace(after)) {
        const close = emphasisClose(src, i + width, width);
        if (close > i + width) {
          const children = parseInline(src.slice(i + width, close), links, depth + 1);
          push(width === 2 ? { kind: 'strong', children } : { kind: 'em', children });
          i = close + width;
          continue;
        }
      }
      text += src.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === 'h' && links && AUTOLINK_AFTER.test(src.charAt(i - 1) || ' ')) {
      const bare = matchAt(BARE_URL, src, i);
      if (bare !== null) {
        const url = trimUrlEnd(bare[0]);
        if (url.length > 'https://'.length) {
          push({ kind: 'link', url, children: [{ kind: 'text', text: url }] });
          i += url.length;
          continue;
        }
      }
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

/** `text` (CRLF or LF) as blocks; only its first `MD_INPUT_MAX` characters are read. */
export function parseMarkdown(text: string): MdBlock[] {
  // The bound lives here, not in callers: the page and main's copy (`codeBlocks`) read the same `SAY_MAX` view.
  return parseBlocks(cutText(text, MD_INPUT_MAX).replace(/\r\n?/g, '\n').split('\n'), 0, { codeIndex: 0 });
}

/** The text of every fenced code block in `text`, by `index` (what `chat:copy{block}` copies). */
export function codeBlocks(text: string): string[] {
  const found: string[] = [];
  const walk = (blocks: readonly MdBlock[]): void => {
    for (const block of blocks) {
      if (block.kind === 'code') found[block.index] = block.text;
      else if (block.kind === 'list') for (const item of block.items) walk(item);
    }
  };
  walk(parseMarkdown(text));
  return found;
}
