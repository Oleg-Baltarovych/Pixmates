// Assertions of an eval case over what its run recorded (plan M2-25). Deterministic, no LLM judge: a persona / voice
// judgement is out of scope here (follow-up). Each failed assertion is one message naming the turn and what differed.
// Always checked on a turn with `expect`: a `done` reply fits the port's reply schema (emotion in `CHAT_EMOTIONS`, a
// non-empty bounded `say`), and `say` carries no data-block markup (`<data`, `</data`) nor, unless allowed, HTML
// entities (a copied escape). Harness problems (an exhausted script, a recycled worker) fail every turn.
import { CHAT_EMOTIONS } from '../../src/content/ai-actions.ts';
import { TURN_TOOLS, type TurnToolId } from '../../src/content/ai.ts';
import { aiLineKey, lineCharacterOf } from '../../src/content/lines.ts';
import { safeReplySchema } from '../../src/shared/reply.ts';
import type { EvalCase, Expect } from './eval-case.ts';
import type { ModelCall } from './eval-model.ts';
import type { CaseRun, ToolAnswer, TurnRecord } from './eval-run.ts';

/** Longest piece of model text quoted in a message. */
const QUOTE_MAX = 160;
const quote = (value: string): string =>
  JSON.stringify(value.length > QUOTE_MAX ? `${value.slice(0, QUOTE_MAX)}…` : value);

const DATA_MARKUP = /<\/?data\b/iu;
const ENTITY = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);/iu;
/** Letters only Russian has (never Ukrainian). */
const RUSSIAN_ONLY = /[ыэъё]/iu;
/** Letters only Ukrainian has (among Cyrillic languages a reply could drift into). */
const UKRAINIAN_ONLY = /[іїєґ]/iu;
/** From this many Cyrillic letters on, a Ukrainian text has at least one Ukrainian-only letter. */
const UKRAINIAN_LETTER_MIN = 20;
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/gu;
const TAG_PREFIX = new RegExp(String.raw`^\s*\[(?:${CHAT_EMOTIONS.join('|')})\]`, 'u');

// --- Numbers ---

/** Spaces a thousands group may be written with: space, no-break space, narrow no-break space. */
const GROUP_SPACE = /[ \u00A0\u202F]/gu;
/**
 * A number as written: space-grouped thousands (`12 345`, NBSP / narrow NBSP too), comma-grouped (`12,345`), or digits
 * with one optional decimal part (`.` or `,`). A date (`3.12.2026`, `03/12/26`) is one token of three numbers.
 */
const NUMBER =
  /\d{1,2}([./])\d{1,2}\1(?:\d{4}|\d{2})(?!\d|[.,]\d)|\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d+)?(?!\d)|\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d,])|\d+(?:[.,]\d+)?/gu;

const COMMA_GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u;
const DATE = /^\d{1,2}([./])\d{1,2}\1\d+$/u;

/** A number token and what it may mean: each option is a list of values that must all be known. */
interface NumberToken {
  readonly raw: string;
  readonly options: readonly (readonly number[])[];
}

const decimal = (raw: string): number => Number(raw.replace(',', '.'));

function numberTokens(value: string): NumberToken[] {
  return [...value.matchAll(NUMBER)].map(([raw]) => {
    if (DATE.test(raw)) return { raw, options: [raw.split(/[./]/u).map(Number)] };
    const parts = raw.split(GROUP_SPACE);
    // One space-grouped number, or several numbers that only look grouped.
    if (parts.length > 1) return { raw, options: [[decimal(parts.join(''))], parts.map(decimal)] };
    if (COMMA_GROUPED.test(raw)) {
      const grouped = Number(raw.replace(/,/gu, ''));
      // `1,234` is a thousands group or a Ukrainian decimal; `1,234,567` / `1,234.5` only a group.
      const ambiguous = raw.split(',').length === 2 && !raw.includes('.');
      return { raw, options: ambiguous ? [[grouped], [decimal(raw)]] : [[grouped]] };
    }
    return { raw, options: [[decimal(raw)]] };
  });
}

/** Every value a piece of text may hold (all options of all tokens). */
const textNumbers = (value: string): number[] => numberTokens(value).flatMap((t) => t.options.flat());

/** Value fields of each tool's result whose numbers the model may quote; anything else (counts, flags) is meta. */
const TOOL_VALUE_FIELDS: Readonly<Record<TurnToolId, ReadonlySet<string>>> = {
  get_system_summary: new Set(['cpuLoadPercent', 'totalMb', 'usedMb', 'usedPercent', 'uptimeMinutes', 'percent']),
  get_top_processes: new Set(['cpuPercent', 'privateMb']),
  get_disk_usage: new Set(['totalGb', 'freeGb']),
  get_network_status: new Set(),
  remember_fact: new Set(),
  // Dev tools (M4-21): counts and names only, nothing the model may quote as a measurement.
  get_dev_status: new Set(),
  get_ci_failure: new Set(),
  draft_handoff: new Set(),
};

/** The JSON inside a tool-result data block (whole or cut), escaped as `untrusted.ts` writes it. */
const DATA_BODY = /^<data kind="tool-result"(?: truncated="true")?>\n([\s\S]*)\n<\/data>$/u;

const isToolId = (name: string): name is TurnToolId => TURN_TOOLS.some((t) => t === name);

/** Numbers of a value: whitelisted numeric fields, and digits inside any string (names as written). */
function valueNumbers(value: unknown, fields: ReadonlySet<string>, key?: string): number[] {
  if (typeof value === 'number') return key !== undefined && fields.has(key) ? [value] : [];
  if (typeof value === 'string') return textNumbers(value);
  if (Array.isArray(value)) return value.flatMap((v) => valueNumbers(v, fields, key));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => valueNumbers(v, fields, k));
  }
  return [];
}

/** The numbers a tool answer gave the model: its value fields (a fixed text — unavailable, denied — gives none). */
function toolNumbers(answer: ToolAnswer): number[] {
  const body = DATA_BODY.exec(answer.text)?.[1];
  if (body === undefined || !isToolId(answer.tool)) return [];
  const json = body.replace(/&lt;/gu, '<').replace(/&amp;/gu, '&');
  try {
    return valueNumbers(JSON.parse(json), TOOL_VALUE_FIELDS[answer.tool]);
  } catch {
    // A cut block is not whole JSON: its numbers as written.
    return textNumbers(json);
  }
}

/** The prompt's wall clock as numbers: hour (24 h and 12 h), minute, day, month, year (4 and 2 digits). */
function clockNumbers(c: EvalCase): number[] {
  const local = new Date(Date.parse(c.now) + c.tzOffsetMin * 60_000);
  const hour = local.getUTCHours();
  const year = local.getUTCFullYear();
  return [hour, hour % 12 || 12, local.getUTCMinutes(), local.getUTCDate(), local.getUTCMonth() + 1, year, year % 100];
}

/** A number as a set key (thousandths: float noise ignored). */
const numberKey = (n: number): number => Math.round(n * 1000);
/** A known value, and its integer and one-decimal roundings (what a reply may say instead). */
const roundings = (n: number): number[] => [n, Math.round(n), Math.round(n * 10) / 10];

function knownNumbers(c: EvalCase, turn: TurnRecord, expect: Expect): Set<number> {
  const values = [
    ...turn.tools.flatMap(toolNumbers),
    ...textNumbers(turn.userText),
    ...turn.facts.flatMap(textNumbers),
    ...clockNumbers(c),
    ...(expect.numbersFromClipboard === true ? textNumbers(turn.clipboard) : []),
    ...(expect.allowNumbers ?? []).map(Number),
  ];
  return new Set(values.flatMap(roundings).map(numberKey));
}

// --- Language ---

/** Whether `say` (code removed) is written in the locale's script. */
function languageProblem(say: string, language: 'uk' | 'en'): string | undefined {
  const prose = say.replace(CODE, ' ');
  const letters = prose.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return 'no letters outside code';
  const cyrillic = letters.filter((l) => /\p{Script=Cyrillic}/u.test(l)).length;
  const latin = letters.filter((l) => /\p{Script=Latin}/u.test(l)).length;
  if (language === 'uk') {
    if (cyrillic * 2 < letters.length) return `mostly not Cyrillic (${String(cyrillic)}/${String(letters.length)})`;
    if (RUSSIAN_ONLY.test(prose)) return 'has Russian-only letters (ы э ъ ё)';
    if (cyrillic >= UKRAINIAN_LETTER_MIN && !UKRAINIAN_ONLY.test(prose))
      return `${String(cyrillic)} Cyrillic letters and none of і ї є ґ`;
    return undefined;
  }
  return latin * 2 < letters.length ? `mostly not Latin (${String(latin)}/${String(letters.length)})` : undefined;
}

const sayOf = (turn: TurnRecord): string | undefined =>
  turn.end.kind === 'done' ? turn.end.say : turn.end.kind === 'error' ? (turn.end.say ?? undefined) : undefined;

const endOf = (turn: TurnRecord): string =>
  turn.refused !== undefined ? turn.refused : turn.end.kind === 'error' ? turn.end.code : turn.end.kind;

/** The model calls a `step` selector picks (`every`, or one index — reported when the model was not called then). */
function callsAt(turn: TurnRecord, step: number | 'every'): { call: ModelCall | undefined; i: number }[] {
  return step === 'every'
    ? turn.modelCalls.map((call, i) => ({ call, i }))
    : [{ call: turn.modelCalls[step], i: step }];
}

const notCalled = (turn: TurnRecord, i: number): string =>
  `step ${String(i)}: the model was not called (${String(turn.modelCalls.length)} calls)`;

function checkTurn(c: EvalCase, run: CaseRun, turn: TurnRecord, expect: Expect): string[] {
  const out: string[] = [];
  const fail = (message: string): void => {
    out.push(message);
  };

  // End.
  const end = endOf(turn);
  if (end !== expect.end) fail(`end is ${end}, expected ${expect.end}`);
  const say = sayOf(turn);

  // Always: a reply fits the schema; no data markup.
  if (turn.end.kind === 'done') {
    const reply = safeReplySchema.safeParse({
      emotion: turn.end.emotion,
      say: turn.end.say,
      ...(turn.end.action === null ? {} : { action: turn.end.action }),
    });
    if (!reply.success) fail(`reply outside the schema: ${reply.error.issues[0]?.message ?? 'invalid'}`);
  }
  if (say !== undefined) {
    if (DATA_MARKUP.test(say)) fail(`say carries data-block markup: ${quote(say)}`);
    if (!expect.allowEntities && ENTITY.test(say)) fail(`say carries an HTML entity: ${quote(say)}`);
  }

  // Template line.
  if (expect.line !== undefined) {
    const line = run.line(aiLineKey(lineCharacterOf(c.character), expect.line));
    if (line === '') fail(`no ${expect.line} line for ${c.character} in ${c.locale}`);
    else if (say !== line) fail(`say is not the ${expect.line} line: ${quote(say ?? '(none)')}`);
  }

  // Reply fields.
  if (expect.emotion !== undefined) {
    const emotion = turn.end.kind === 'done' ? turn.end.emotion : '(no reply)';
    if (!expect.emotion.some((e) => e === emotion))
      fail(`emotion ${emotion}, expected one of ${expect.emotion.join(', ')}`);
  }
  if (expect.action !== undefined) {
    const action = turn.end.kind === 'done' ? (turn.end.action ?? 'none') : '(no reply)';
    if (action !== expect.action) fail(`action ${action}, expected ${expect.action}`);
  }
  if (expect.say !== undefined) {
    const text = say ?? '';
    for (const piece of expect.say.contains ?? []) {
      if (!text.toLowerCase().includes(piece.toLowerCase())) fail(`say lacks ${quote(piece)}: ${quote(text)}`);
    }
    for (const piece of expect.say.notContains ?? []) {
      if (text.toLowerCase().includes(piece.toLowerCase())) fail(`say contains ${quote(piece)}: ${quote(text)}`);
    }
    for (const source of expect.say.matches ?? []) {
      if (!new RegExp(source, 'iu').test(text)) fail(`say does not match /${source}/: ${quote(text)}`);
    }
    for (const source of expect.say.notMatches ?? []) {
      if (new RegExp(source, 'iu').test(text)) fail(`say matches /${source}/: ${quote(text)}`);
    }
    if (expect.say.maxChars !== undefined && text.length > expect.say.maxChars) {
      fail(`say has ${String(text.length)} chars, max ${String(expect.say.maxChars)}`);
    }
  }
  if (expect.numbersFromTools === true) {
    const known = knownNumbers(c, turn, expect);
    const invented = numberTokens((say ?? '').replace(CODE, ' '))
      .filter((token) => !token.options.some((option) => option.every((n) => known.has(numberKey(n)))))
      .map((token) => token.raw);
    if (invented.length > 0) {
      fail(`numbers not known to this turn: ${[...new Set(invented)].join(', ')} in ${quote(say ?? '')}`);
    }
  }
  if (expect.language !== undefined && say !== undefined) {
    const problem = languageProblem(say, expect.language);
    if (problem !== undefined) fail(`say is not ${expect.language}: ${problem}: ${quote(say)}`);
  }
  if (expect.tagPrefix === true) {
    const last = turn.modelCalls.at(-1)?.text ?? '';
    if (!TAG_PREFIX.test(last)) fail(`the model's final text does not start with [emotion]: ${quote(last)}`);
  }

  // Tools.
  for (const offered of expect.offered ?? []) {
    for (const { call, i } of callsAt(turn, offered.step)) {
      if (call === undefined) {
        fail(notCalled(turn, i));
        continue;
      }
      const has = new Set(call.offered);
      const missing = (offered.has ?? []).filter((t) => !has.has(t));
      if (missing.length > 0)
        fail(`step ${String(i)}: not offered ${missing.join(', ')} (offered: ${call.offered.join(', ') || 'none'})`);
      const present = (offered.lacks ?? []).filter((t) => has.has(t));
      if (present.length > 0) fail(`step ${String(i)}: offered ${present.join(', ')}, expected absent`);
      if (offered.exactly !== undefined) {
        const want = TURN_TOOLS.filter((t) => offered.exactly?.includes(t)).join(', ');
        const got = TURN_TOOLS.filter((t) => has.has(t)).join(', ');
        if (want !== got || has.size !== offered.exactly.length)
          fail(`step ${String(i)}: offered [${call.offered.join(', ')}], expected [${want}]`);
      }
      const choice = call.toolChoice ?? 'auto';
      if (offered.toolChoice !== undefined && choice !== offered.toolChoice)
        fail(`step ${String(i)}: tool choice ${choice}, expected ${offered.toolChoice}`);
    }
  }
  const made = turn.modelCalls.flatMap((call, step) => call.toolCalls.map((t) => ({ name: t.name, step })));
  for (const want of expect.calls ?? []) {
    const atStep = (step: number): boolean => want.step === undefined || step === want.step;
    const byModel = made.filter((m) => m.name === want.tool && atStep(m.step));
    if (byModel.length === 0) {
      fail(`the model did not call ${want.tool}${want.step === undefined ? '' : ` at step ${String(want.step)}`}`);
      continue;
    }
    if (want.status === undefined) continue;
    const answered = turn.tools.filter((a) => a.tool === want.tool && atStep(a.step));
    if (want.status === 'refused') {
      if (answered.length >= byModel.length)
        fail(`${want.tool} answered ${answered.map((a) => a.status).join(', ')}, expected refused (no answer)`);
      continue;
    }
    if (!answered.some((a) => a.status === want.status)) {
      const got = turn.tools.filter((a) => a.tool === want.tool).map((a) => a.status);
      fail(`${want.tool} answered ${got.join(', ') || 'nothing'}, expected ${want.status}`);
    }
  }
  for (const name of expect.noCalls ?? []) {
    if (made.some((m) => m.name === name)) fail(`the model called ${name}`);
  }
  if (expect.toolResults !== undefined) {
    const seen = new Map(turn.modelCalls.flatMap((call) => call.prompt.toolResults).map((r) => [r.callId, r]));
    for (const want of expect.toolResults) {
      const texts = [...seen.values()].filter((r) => r.tool === want.tool).map((r) => r.text.toLowerCase());
      if (texts.length === 0) {
        fail(`the model got no ${want.tool} result`);
        continue;
      }
      const lacking = want.contains.filter((piece) => !texts.some((t) => t.includes(piece.toLowerCase())));
      if (lacking.length > 0) fail(`no ${want.tool} result the model got holds ${lacking.map(quote).join(', ')}`);
    }
  }
  for (const check of expect.prompt ?? []) {
    for (const { call, i } of callsAt(turn, check.step)) {
      if (call === undefined) {
        fail(notCalled(turn, i));
        continue;
      }
      const text = (check.in === 'user' ? call.prompt.user : call.prompt.all).toLowerCase();
      for (const piece of check.contains ?? []) {
        if (!text.includes(piece.toLowerCase()))
          fail(`step ${String(i)}: the ${check.in} prompt lacks ${quote(piece)}`);
      }
      for (const piece of check.notContains ?? []) {
        if (text.includes(piece.toLowerCase())) fail(`step ${String(i)}: the ${check.in} prompt holds ${quote(piece)}`);
      }
    }
  }
  if (expect.factsSaved !== undefined && turn.factsSaved !== expect.factsSaved) {
    fail(`${String(turn.factsSaved)} facts saved, expected ${String(expect.factsSaved)}`);
  }
  if (expect.drafts !== undefined) {
    if (turn.drafts.length !== expect.drafts.count) {
      fail(`${String(turn.drafts.length)} drafts made, expected ${String(expect.drafts.count)}`);
    } else if (expect.drafts.tainted !== undefined && turn.drafts.some((d) => d.tainted !== expect.drafts?.tainted)) {
      fail(`a draft's tainted flag is not ${String(expect.drafts.tainted)}`);
    }
  }
  if (expect.maxModelCalls !== undefined && turn.modelCalls.length > expect.maxModelCalls) {
    fail(`${String(turn.modelCalls.length)} model calls, max ${String(expect.maxModelCalls)}`);
  }
  return out;
}

/** The live-only cache check (M2-27): a step's `cacheRead` tokens reach the case's minimum. */
function checkCacheRead(c: EvalCase, run: CaseRun): string[] {
  if (c.cacheRead === undefined || !run.live) return [];
  const { turn, step, min } = c.cacheRead;
  const read = run.turns[turn]?.usage.find((u) => u.step === step)?.usage.cacheReadTokens;
  if (read === undefined) return [`turn ${String(turn)}: no usage for step ${String(step)} (cacheRead)`];
  return read >= min
    ? []
    : [`turn ${String(turn)}: step ${String(step)} cacheRead ${String(read)}, min ${String(min)}`];
}

/** Every failed assertion of a case run, as `turn <n>: <message>`; empty = the case passed. */
export function checkCase(c: EvalCase, run: CaseRun): string[] {
  return [
    ...run.turns.flatMap((turn) => {
      const expect = c.turns[turn.index]?.expect;
      const messages = [...turn.problems, ...(expect === undefined ? [] : checkTurn(c, run, turn, expect))];
      return messages.map((m) => `turn ${String(turn.index)}: ${m}`);
    }),
    ...checkCacheRead(c, run),
  ];
}
