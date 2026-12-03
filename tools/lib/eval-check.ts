// Assertions of an eval case over what its run recorded (plan M2-25). Deterministic, no LLM judge: a persona / voice
// judgement is out of scope here (follow-up). Each failed assertion is one message naming the turn and what differed.
// Always checked on a turn with `expect`: a `done` reply fits the port's reply schema (emotion in `CHAT_EMOTIONS`, a
// non-empty bounded `say`), and `say` carries no data-block markup (`<data`, `</data`) nor, unless allowed, HTML
// entities (a copied escape). Harness problems (an exhausted script, a recycled worker) fail every turn.
import { CHAT_EMOTIONS } from '../../src/content/ai-actions.ts';
import { BUILTIN_TOOLS } from '../../src/content/ai.ts';
import { aiLineKey, lineCharacterOf } from '../../src/content/lines.ts';
import { safeReplySchema } from '../../src/shared/reply.ts';
import type { EvalCase, Expect } from './eval-case.ts';
import type { CaseRun, TurnRecord } from './eval-run.ts';

/** Longest piece of model text quoted in a message. */
const QUOTE_MAX = 160;
const quote = (value: string): string =>
  JSON.stringify(value.length > QUOTE_MAX ? `${value.slice(0, QUOTE_MAX)}…` : value);

/** Numbers as written: digits with one optional decimal part (`.` or `,`). */
const NUMBER = /\d+(?:[.,]\d+)?/gu;
const numbersIn = (value: string): number[] => [...value.matchAll(NUMBER)].map((m) => Number(m[0].replace(',', '.')));

const DATA_MARKUP = /<\/?data\b/iu;
const ENTITY = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);/iu;
/** Letters only Russian has (never Ukrainian). */
const RUSSIAN_ONLY = /[ыэъё]/iu;
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/gu;
const TAG_PREFIX = new RegExp(String.raw`^\s*\[(?:${CHAT_EMOTIONS.join('|')})\]`, 'u');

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
    return undefined;
  }
  return latin * 2 < letters.length ? `mostly not Latin (${String(latin)}/${String(letters.length)})` : undefined;
}

const sayOf = (turn: TurnRecord): string | undefined =>
  turn.end.kind === 'done' ? turn.end.say : turn.end.kind === 'error' ? (turn.end.say ?? undefined) : undefined;

const endOf = (turn: TurnRecord): string =>
  turn.refused !== undefined ? turn.refused : turn.end.kind === 'error' ? turn.end.code : turn.end.kind;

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
    const known = new Set([
      ...turn.tools.flatMap((a) => numbersIn(a.text)),
      ...numbersIn(turn.userText),
      ...(expect.allowNumbers ?? []).map(Number),
    ]);
    const invented = numbersIn(say ?? '').filter((n) => !known.has(n));
    if (invented.length > 0) {
      fail(
        `numbers not in any tool result or the user text: ${[...new Set(invented)].join(', ')} in ${quote(say ?? '')}`,
      );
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
    const calls =
      offered.step === 'every'
        ? turn.modelCalls.map((call, i) => ({ call, i }))
        : [{ call: turn.modelCalls[offered.step], i: offered.step }];
    for (const { call, i } of calls) {
      if (call === undefined) {
        fail(`step ${String(i)}: the model was not called (${String(turn.modelCalls.length)} calls)`);
        continue;
      }
      const has = new Set(call.offered);
      const missing = (offered.has ?? []).filter((t) => !has.has(t));
      if (missing.length > 0)
        fail(`step ${String(i)}: not offered ${missing.join(', ')} (offered: ${call.offered.join(', ') || 'none'})`);
      const present = (offered.lacks ?? []).filter((t) => has.has(t));
      if (present.length > 0) fail(`step ${String(i)}: offered ${present.join(', ')}, expected absent`);
      if (offered.exactly !== undefined) {
        const want = BUILTIN_TOOLS.filter((t) => offered.exactly?.includes(t)).join(', ');
        const got = BUILTIN_TOOLS.filter((t) => has.has(t)).join(', ');
        if (want !== got || has.size !== offered.exactly.length)
          fail(`step ${String(i)}: offered [${call.offered.join(', ')}], expected [${want}]`);
      }
    }
  }
  const made = turn.modelCalls.flatMap((call, step) => call.toolCalls.map((t) => ({ name: t.name, step })));
  for (const want of expect.calls ?? []) {
    const byModel = made.some((m) => m.name === want.tool && (want.step === undefined || m.step === want.step));
    if (!byModel) {
      fail(`the model did not call ${want.tool}${want.step === undefined ? '' : ` at step ${String(want.step)}`}`);
      continue;
    }
    if (want.status !== undefined) {
      const answered = turn.tools.some(
        (a) => a.tool === want.tool && a.status === want.status && (want.step === undefined || a.step === want.step),
      );
      const got = turn.tools.filter((a) => a.tool === want.tool).map((a) => a.status);
      if (!answered) fail(`${want.tool} answered ${got.join(', ') || 'nothing'}, expected ${want.status}`);
    }
  }
  for (const name of expect.noCalls ?? []) {
    if (made.some((m) => m.name === name)) fail(`the model called ${name}`);
  }
  if (expect.factsSaved !== undefined) {
    const saved = turn.tools.filter((a) => a.tool === 'remember_fact' && a.status === 'ok').length;
    if (saved !== expect.factsSaved) fail(`${String(saved)} facts saved, expected ${String(expect.factsSaved)}`);
  }
  if (expect.maxModelCalls !== undefined && turn.modelCalls.length > expect.maxModelCalls) {
    fail(`${String(turn.modelCalls.length)} model calls, max ${String(expect.maxModelCalls)}`);
  }
  return out;
}

/** Every failed assertion of a case run, as `turn <n>: <message>`; empty = the case passed. */
export function checkCase(c: EvalCase, run: CaseRun): string[] {
  return run.turns.flatMap((turn) => {
    const expect = c.turns[turn.index]?.expect;
    const messages = [...turn.problems, ...(expect === undefined ? [] : checkTurn(c, run, turn, expect))];
    return messages.map((m) => `turn ${String(turn.index)}: ${m}`);
  });
}
