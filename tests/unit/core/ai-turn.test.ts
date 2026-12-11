import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TOOL_RESULT,
  BUILTIN_TOOLS,
  CHARS_PER_TOKEN_EST,
  CLIPBOARD_MAX,
  DAILY_TOKEN_BUDGET,
  HISTORY_MAX_TOKENS,
  STABLE_PREFIX_TOKENS_EST,
  STEP_CAP,
  STEP_OUTPUT_TOKENS_MAX,
  STEP_TOOL_RESULTS_TOKENS_EST,
  TURN_FAILURES,
  USER_MESSAGE_MAX,
  type BuiltinToolId,
  type TurnFailure,
} from '../../../src/content/ai.ts';
import { INPUT_LIMITS } from '../../../src/content/behavior.ts';
import {
  budgetVerdict,
  failureMoment,
  planTurn,
  stepCap,
  taintAfterStep,
  toolsAfter,
  turnEstimate,
  type BudgetInput,
  type BudgetVerdict,
  type ClipboardContent,
  type DevOffer,
  type DisclosureState,
  type McpOffer,
  type ProviderState,
  type TurnInput,
  type TurnPlan,
} from '../../../src/core/ai/turn.ts';
import type { TaintSource } from '../../../src/core/tools/policy.ts';

// Plan M2 Design → Core (`ai/turn.ts`), row M2-06 with its review notes; ADR 013 §3 (D-43 history taint); D-39 (the
// clipboard is an attachment read only on the explicit action), D-40 (`remember_fact` never in a tainted turn), D-41
// (daily token budget for every provider).

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** 2026-12-01 00:00 UTC: a whole number of days since the epoch, so local-day arithmetic stays readable. */
const MIDNIGHT_UTC = Date.UTC(2026, 11, 1);
const UTC_DAY = MIDNIGHT_UTC / DAY_MS;
/** Kyiv in winter: UTC+2. */
const KYIV = 120;

/** No dev feature on: the M2 tool set (M4-06 gates the dev tools, `ai-turn-dev.test.ts`). */
const NO_DEV: DevOffer = { ciFailure: false, handoff: false, status: false };

const OK_BUDGET: BudgetVerdict = { kind: 'ok', day: UTC_DAY, usedToday: 0, remaining: DAILY_TOKEN_BUDGET };

/** A clean, ready turn: a typed message, a provider with a key, disclosure acknowledged, budget left, no history taint. */
const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  trigger: { kind: 'message' },
  provider: 'ready',
  disclosure: 'acked',
  budget: OK_BUDGET,
  historyTaint: [],
  mcp: 'none',
  dev: NO_DEV,
  ...over,
});

const explain = (clipboard: 'text' | 'empty' | 'not-text'): TurnInput['trigger'] => ({
  kind: 'explain-clipboard',
  clipboard,
});

/** The LLM plan, or a failed expectation (narrows the union for the field checks). */
const llm = (plan: TurnPlan): Extract<TurnPlan, { kind: 'llm' }> => {
  if (plan.kind !== 'llm') throw new Error(`expected an llm plan, got ${JSON.stringify(plan)}`);
  return plan;
};

const template = (moment: string) => ({ kind: 'template', moment });

const ALL_BUT_MEMORY = BUILTIN_TOOLS.filter((t) => t !== 'remember_fact');
const EXTERNAL: TaintSource = { kind: 'external' };
const HISTORY_CAL: TaintSource = { kind: 'history', serverId: 'cal' };

/**
 * Values a corrupt settings file or a buggy caller could pass despite the types (built at runtime, not literals).
 * Every `raw(…) as X` below is a deliberate invalid value: the cast is the point of the fail-closed test.
 */
const raw = (text: string): string => text; // widened to `string`, so a cast below narrows it to a union it is not in

describe('planTurn — provider and disclosure states', () => {
  it('plans an LLM turn with every built-in tool for a clean typed message', () => {
    expect(planTurn(input())).toEqual({
      kind: 'llm',
      tools: BUILTIN_TOOLS,
      maxSteps: STEP_CAP.builtin,
      attachment: null,
      taint: [],
    });
  });

  it('answers with the noProvider line when no provider is configured', () => {
    expect(planTurn(input({ provider: 'none' }))).toEqual(template('noProvider'));
  });

  it('answers with the noSecrets line when the saved key cannot be read', () => {
    expect(planTurn(input({ provider: 'no-secrets' }))).toEqual(template('noSecrets'));
  });

  it('treats an unknown provider state as no provider (fail closed: nothing is sent)', () => {
    expect(planTurn(input({ provider: raw('maybe') as ProviderState }))).toEqual(template('noProvider'));
  });

  it('asks for the one-time disclosure before the first call to a provider', () => {
    expect(planTurn(input({ disclosure: 'needed' }))).toEqual({ kind: 'disclose' });
  });

  it('treats an unknown disclosure state as not acknowledged', () => {
    expect(planTurn(input({ disclosure: raw('later') as DisclosureState }))).toEqual({ kind: 'disclose' });
  });

  it('asks for the disclosure before attaching copied text (the clipboard is sent only after the ack)', () => {
    expect(planTurn(input({ disclosure: 'needed', trigger: explain('text') }))).toEqual({ kind: 'disclose' });
  });

  it('reports an unreadable key before an empty clipboard (fix the key first)', () => {
    expect(planTurn(input({ provider: 'no-secrets', trigger: explain('empty') }))).toEqual(template('noSecrets'));
  });

  it('reports a missing provider before the disclosure (nothing could be sent anyway)', () => {
    expect(planTurn(input({ provider: 'none', disclosure: 'needed' }))).toEqual(template('noProvider'));
  });

  it('does not ask for the disclosure when a template answers without any call', () => {
    expect(planTurn(input({ disclosure: 'needed', trigger: explain('empty') }))).toEqual(template('emptyClipboard'));
    expect(planTurn(input({ disclosure: 'needed', budget: { kind: 'invalid' } }))).toEqual(template('budget'));
  });
});

describe('planTurn — clipboard (D-39)', () => {
  it('never attaches the clipboard without the explicit chip or tray action', () => {
    const plan = llm(planTurn(input({ trigger: { kind: 'message' } })));
    expect(plan.attachment).toBeNull();
    expect(plan.taint).toEqual([]);
  });

  it('attaches copied text for «explain this» and marks the turn external-tainted', () => {
    const plan = llm(planTurn(input({ trigger: explain('text') })));
    expect(plan.attachment).toBe('clipboard');
    expect(plan.taint).toEqual([EXTERNAL]);
    expect(plan.tools).toEqual(ALL_BUT_MEMORY);
  });

  it('answers an empty clipboard with the emptyClipboard line, no LLM call', () => {
    expect(planTurn(input({ trigger: explain('empty') }))).toEqual(template('emptyClipboard'));
  });

  it('answers a non-text clipboard (an image, files) with the emptyClipboard line, no LLM call', () => {
    expect(planTurn(input({ trigger: explain('not-text') }))).toEqual(template('emptyClipboard'));
  });

  it('treats an unknown clipboard state as having no text', () => {
    expect(
      planTurn(input({ trigger: { kind: 'explain-clipboard', clipboard: raw('html') as ClipboardContent } })),
    ).toEqual(template('emptyClipboard'));
  });

  it('treats an unknown trigger as a plain message: no attachment', () => {
    const plan = llm(planTurn(input({ trigger: { kind: raw('poke') as 'message' } })));
    expect(plan.attachment).toBeNull();
  });

  it('reports the empty clipboard before the budget (the actionable reason first)', () => {
    expect(planTurn(input({ trigger: explain('empty'), budget: { kind: 'invalid' } }))).toEqual(
      template('emptyClipboard'),
    );
  });
});

describe('planTurn — budget (D-41)', () => {
  it('answers with the budget line once the daily budget is used up', () => {
    const over: BudgetVerdict = { kind: 'over', day: UTC_DAY, usedToday: DAILY_TOKEN_BUDGET };
    expect(planTurn(input({ budget: over }))).toEqual(template('budget'));
  });

  it('answers with the budget line when the budget could not be computed (fail closed)', () => {
    expect(planTurn(input({ budget: { kind: 'invalid' } }))).toEqual(template('budget'));
  });

  it('answers with the budget line for an unknown verdict', () => {
    expect(planTurn(input({ budget: { kind: raw('fine') as 'invalid' } }))).toEqual(template('budget'));
  });

  it('applies the budget to an «explain this» turn too', () => {
    const over: BudgetVerdict = { kind: 'over', day: UTC_DAY, usedToday: DAILY_TOKEN_BUDGET };
    expect(planTurn(input({ trigger: explain('text'), budget: over }))).toEqual(template('budget'));
  });
});

describe('planTurn — taint and tools (D-40, D-43)', () => {
  it('drops remember_fact from step one when the history window is tainted', () => {
    const plan = llm(planTurn(input({ historyTaint: [EXTERNAL] })));
    expect(plan.tools).toEqual(ALL_BUT_MEMORY);
    expect(plan.taint).toEqual([EXTERNAL]);
  });

  it('treats MCP history taint like any other source: no remember_fact', () => {
    const plan = llm(planTurn(input({ historyTaint: [HISTORY_CAL] })));
    expect(plan.tools).not.toContain('remember_fact');
    expect(plan.taint).toEqual([HISTORY_CAL]);
  });

  it('carries the history taint and adds external for the clipboard attachment', () => {
    const plan = llm(planTurn(input({ trigger: explain('text'), historyTaint: [HISTORY_CAL] })));
    expect(plan.taint).toEqual([HISTORY_CAL, EXTERNAL]);
    expect(plan.tools).toEqual(ALL_BUT_MEMORY);
  });

  it('does not share the caller’s history array (the plan is a value)', () => {
    const history: TaintSource[] = [];
    const plan = llm(planTurn(input({ historyTaint: history })));
    history.push(EXTERNAL);
    expect(plan.taint).toEqual([]);
  });

  it('keeps an unknown taint kind tainting (fail closed)', () => {
    const odd = { kind: raw('window-title') as 'external' };
    expect(llm(planTurn(input({ historyTaint: [odd] }))).tools).not.toContain('remember_fact');
  });
});

describe('planTurn — step caps (SPEC §6.4, ADR 013 §3)', () => {
  it('caps a built-in-only turn at STEP_CAP.builtin (4)', () => {
    expect(llm(planTurn(input({ mcp: 'none' }))).maxSteps).toBe(STEP_CAP.builtin);
    expect(STEP_CAP.builtin).toBe(4);
  });

  it('caps a turn that offers MCP tools at STEP_CAP.mcp (6)', () => {
    expect(llm(planTurn(input({ mcp: 'offered' }))).maxSteps).toBe(STEP_CAP.mcp);
    expect(STEP_CAP.mcp).toBe(6);
  });

  it('uses the smaller built-in cap for an unknown MCP state (fail closed)', () => {
    expect(llm(planTurn(input({ mcp: raw('some') as McpOffer }))).maxSteps).toBe(STEP_CAP.builtin);
  });
});

describe('toolsAfter — the tool set for the next steps', () => {
  it('offers every built-in tool while nothing untrusted is in the prompt', () => {
    expect(toolsAfter([], BUILTIN_TOOLS)).toEqual(BUILTIN_TOOLS);
  });

  it('returns a fresh array, never the caller’s list', () => {
    expect(toolsAfter([], BUILTIN_TOOLS)).not.toBe(BUILTIN_TOOLS);
  });

  it('equals the plan’s tools for the plan’s taint', () => {
    const plan = llm(planTurn(input({ trigger: explain('text') })));
    expect(plan.tools).toEqual(toolsAfter(plan.taint, BUILTIN_TOOLS));
  });

  it('drops remember_fact after a result carrying names (main adds external) and keeps the read tools', () => {
    expect(toolsAfter([EXTERNAL], BUILTIN_TOOLS)).toEqual(ALL_BUT_MEMORY);
  });

  it('drops remember_fact for every taint source kind', () => {
    const sources: TaintSource[] = [EXTERNAL, HISTORY_CAL, { kind: 'mcp-result', serverId: 'gh' }];
    for (const source of sources) expect(toolsAfter([source], BUILTIN_TOOLS)).not.toContain('remember_fact');
  });
});

describe('taintAfterStep — built-in results that carry outside text taint the next steps', () => {
  it('marks names from a process list as external: the next step loses remember_fact', () => {
    const taint = taintAfterStep([], ['get_top_processes']);
    expect(taint).toEqual([EXTERNAL]);
    expect(toolsAfter(taint, BUILTIN_TOOLS)).toEqual(ALL_BUT_MEMORY);
  });

  it('keeps a turn clean after a network-status result (no outside text)', () => {
    const taint = taintAfterStep([], ['get_network_status']);
    expect(taint).toEqual([]);
    expect(toolsAfter(taint, BUILTIN_TOOLS)).toEqual(BUILTIN_TOOLS);
  });

  it('keeps a turn clean after remember_fact (an in-app confirmation)', () => {
    expect(taintAfterStep([], ['remember_fact'])).toEqual([]);
  });

  it('taints when any one of several parallel results is untrusted', () => {
    expect(taintAfterStep([], ['get_network_status', 'get_disk_usage'])).toEqual([EXTERNAL]);
  });

  it('taints after every result the content marks untrusted', () => {
    const untrusted = BUILTIN_TOOLS.filter((t) => BUILTIN_TOOL_RESULT[t] === 'untrusted');
    expect(untrusted).toEqual(['get_system_summary', 'get_top_processes', 'get_disk_usage']);
    for (const tool of untrusted) expect(taintAfterStep([], [tool])).not.toEqual([]);
  });

  it('never drops existing taint', () => {
    expect(taintAfterStep([HISTORY_CAL], ['get_network_status'])).toEqual([HISTORY_CAL]);
    expect(taintAfterStep([HISTORY_CAL], ['get_top_processes'])).toEqual([HISTORY_CAL, EXTERNAL]);
  });

  it('returns a fresh array (the caller’s taint is not mutated)', () => {
    const before: TaintSource[] = [];
    const after = taintAfterStep(before, ['get_top_processes']);
    expect(before).toEqual([]);
    expect(taintAfterStep(before, [])).not.toBe(before);
    expect(after).not.toBe(before);
  });

  it('treats an unknown tool id as untrusted (fail closed)', () => {
    expect(taintAfterStep([], [raw('read_inbox') as BuiltinToolId])).toEqual([EXTERNAL]);
  });

  it('chains with planTurn: a clean turn becomes tainted after a disk-usage step', () => {
    const plan = llm(planTurn(input()));
    expect(plan.tools).toContain('remember_fact');
    expect(toolsAfter(taintAfterStep(plan.taint, ['get_disk_usage']), plan.tools)).not.toContain('remember_fact');
  });
});

describe('stepCap — the turn’s step cap', () => {
  it('is STEP_CAP.builtin without MCP, STEP_CAP.mcp with MCP, the smaller cap for an unknown value', () => {
    expect(stepCap('none')).toBe(STEP_CAP.builtin);
    expect(stepCap('offered')).toBe(STEP_CAP.mcp);
    expect(stepCap(raw('some') as McpOffer)).toBe(STEP_CAP.builtin);
  });
});

/** The token estimate of one turn's inputs; a 4-step built-in turn with nothing new by default. */
const estimateOf = (over: Partial<Parameters<typeof turnEstimate>[0]> = {}): ReturnType<typeof turnEstimate> =>
  turnEstimate({ maxSteps: STEP_CAP.builtin, historyTokens: 0, messageChars: 0, attachmentChars: 0, ...over });
const estimate = (over: Partial<Parameters<typeof turnEstimate>[0]> = {}): number => estimateOf(over).total;

describe('turnEstimate — the budget reserves the whole turn, not one call (D-41)', () => {
  it('charges every step the stable prefix, the tool-result allowance and the output cap', () => {
    expect(estimate({ maxSteps: 1 })).toBe(
      STABLE_PREFIX_TOKENS_EST + STEP_TOOL_RESULTS_TOKENS_EST + STEP_OUTPUT_TOKENS_MAX,
    );
  });

  it('re-sends history, the message and the attachment on every step', () => {
    const oneStep = estimate({ maxSteps: 1, historyTokens: 1_000, messageChars: 300, attachmentChars: 600 });
    const base = estimate({ maxSteps: 1 });
    expect(oneStep - base).toBe(1_000 + 300 / CHARS_PER_TOKEN_EST + 600 / CHARS_PER_TOKEN_EST);
    expect(estimate({ historyTokens: 1_000, messageChars: 300, attachmentChars: 600 })).toBe(
      oneStep * STEP_CAP.builtin,
    );
  });

  it('gives the input one step sends: prefix + history + new text, plus the tool-result allowance after step 0', () => {
    const input = { historyTokens: 1_000, messageChars: 300, attachmentChars: 600 };
    const sent = STABLE_PREFIX_TOKENS_EST + 1_000 + (300 + 600) / CHARS_PER_TOKEN_EST;
    expect(estimateOf(input).stepInput).toEqual({ first: sent, later: sent + STEP_TOOL_RESULTS_TOKENS_EST });
    // The step's input is below its share of the reservation (that share also holds the output cap).
    expect(estimateOf(input).stepInput.later).toBeLessThan(estimate(input) / STEP_CAP.builtin);
  });

  it('rounds characters up to whole tokens', () => {
    expect(estimate({ maxSteps: 1, messageChars: 1 }) - estimate({ maxSteps: 1 })).toBe(1);
  });

  it('puts a 4-step worst-case turn over a budget that one step would still fit', () => {
    const worst = { historyTokens: HISTORY_MAX_TOKENS, messageChars: USER_MESSAGE_MAX, attachmentChars: CLIPBOARD_MAX };
    const turn = estimate(worst);
    const oneStep = estimate({ ...worst, maxSteps: 1 });
    const usage = { day: UTC_DAY, tokens: DAILY_TOKEN_BUDGET - 2 * oneStep };
    expect(budgetVerdict(budget({ usage, estimate: oneStep })).kind).toBe('ok');
    expect(budgetVerdict(budget({ usage, estimate: turn })).kind).toBe('over');
    expect(
      budgetVerdict(budget({ usage: { day: UTC_DAY, tokens: DAILY_TOKEN_BUDGET - turn }, estimate: turn })).kind,
    ).toBe('ok');
  });

  it.each<[string, Partial<Parameters<typeof turnEstimate>[0]>]>([
    ['zero steps', { maxSteps: 0 }],
    ['fractional steps', { maxSteps: 2.5 }],
    ['negative history', { historyTokens: -1 }],
    ['non-finite history', { historyTokens: Number.NaN }],
    ['negative message chars', { messageChars: -10 }],
    ['infinite attachment chars', { attachmentChars: Number.POSITIVE_INFINITY }],
  ])('is not a finite amount for %s, so budgetVerdict says invalid (fail closed)', (_, over) => {
    const value = estimate(over);
    expect(Number.isFinite(value)).toBe(false);
    expect(budgetVerdict(budget({ estimate: value }))).toEqual({ kind: 'invalid' });
  });
});

/** A budget check at `now` with the stored counter of the last local day it counted. */
const budget = (over: Partial<BudgetInput> = {}): BudgetInput => ({
  usage: null,
  limit: DAILY_TOKEN_BUDGET,
  estimate: 0,
  now: MIDNIGHT_UTC + 12 * 60 * MINUTE_MS,
  tzOffsetMin: 0,
  ...over,
});

describe('budgetVerdict — daily token budget (D-41)', () => {
  it('has the whole budget on a day with no usage', () => {
    expect(budgetVerdict(budget())).toEqual({
      kind: 'ok',
      day: UTC_DAY,
      usedToday: 0,
      remaining: DAILY_TOKEN_BUDGET,
    });
  });

  it('counts today’s tokens', () => {
    expect(budgetVerdict(budget({ usage: { day: UTC_DAY, tokens: 30_000 } }))).toEqual({
      kind: 'ok',
      day: UTC_DAY,
      usedToday: 30_000,
      remaining: DAILY_TOKEN_BUDGET - 30_000,
    });
  });

  it('is over once today’s tokens reach the limit', () => {
    expect(budgetVerdict(budget({ usage: { day: UTC_DAY, tokens: DAILY_TOKEN_BUDGET } }))).toEqual({
      kind: 'over',
      day: UTC_DAY,
      usedToday: DAILY_TOKEN_BUDGET,
    });
  });

  it('is over when this call’s estimate would cross the limit', () => {
    const used = DAILY_TOKEN_BUDGET - 1_000;
    expect(budgetVerdict(budget({ usage: { day: UTC_DAY, tokens: used }, estimate: 1_001 })).kind).toBe('over');
    expect(budgetVerdict(budget({ usage: { day: UTC_DAY, tokens: used }, estimate: 1_000 })).kind).toBe('ok');
  });

  it('is over for a zero limit (the user switched the budget off)', () => {
    expect(budgetVerdict(budget({ limit: 0 })).kind).toBe('over');
  });

  it('rolls over at local midnight: yesterday’s tokens do not count', () => {
    const verdict = budgetVerdict(budget({ usage: { day: UTC_DAY - 1, tokens: DAILY_TOKEN_BUDGET } }));
    expect(verdict).toEqual({ kind: 'ok', day: UTC_DAY, usedToday: 0, remaining: DAILY_TOKEN_BUDGET });
  });

  it('uses the local day, not the UTC day: 23:30 UTC is already tomorrow in Kyiv', () => {
    const now = MIDNIGHT_UTC + DAY_MS - 30 * MINUTE_MS;
    const usage = { day: UTC_DAY, tokens: DAILY_TOKEN_BUDGET };
    expect(budgetVerdict(budget({ now, tzOffsetMin: 0, usage })).kind).toBe('over');
    expect(budgetVerdict(budget({ now, tzOffsetMin: KYIV, usage }))).toEqual({
      kind: 'ok',
      day: UTC_DAY + 1,
      usedToday: 0,
      remaining: DAILY_TOKEN_BUDGET,
    });
  });

  it('switches days exactly at local midnight', () => {
    const localMidnight = MIDNIGHT_UTC - KYIV * MINUTE_MS;
    expect(budgetVerdict(budget({ now: localMidnight - 1, tzOffsetMin: KYIV }))).toMatchObject({ day: UTC_DAY - 1 });
    expect(budgetVerdict(budget({ now: localMidnight, tzOffsetMin: KYIV }))).toMatchObject({ day: UTC_DAY });
  });

  it('uses the local day west of UTC too: 01:00 UTC is still yesterday at UTC−5', () => {
    const now = MIDNIGHT_UTC + 60 * MINUTE_MS;
    expect(budgetVerdict(budget({ now, tzOffsetMin: -300 }))).toMatchObject({ day: UTC_DAY - 1 });
  });

  it('starts a fresh day when the stored counter is from a later day (the clock stepped back)', () => {
    const verdict = budgetVerdict(budget({ usage: { day: UTC_DAY + 1, tokens: DAILY_TOKEN_BUDGET } }));
    expect(verdict).toMatchObject({ kind: 'ok', usedToday: 0 });
  });

  it.each<[string, Partial<BudgetInput>]>([
    ['a non-finite now', { now: Number.NaN }],
    ['a non-finite time zone offset', { tzOffsetMin: Number.POSITIVE_INFINITY }],
    ['a time zone offset beyond UTC+14', { tzOffsetMin: INPUT_LIMITS.tzOffsetMin + 1 }],
    ['a time zone offset beyond UTC−14', { tzOffsetMin: -INPUT_LIMITS.tzOffsetMin - 1 }],
    ['a negative limit', { limit: -1 }],
    ['a non-finite limit', { limit: Number.NaN }],
    ['a negative estimate', { estimate: -5 }],
    ['a non-finite estimate', { estimate: Number.POSITIVE_INFINITY }],
    ['negative stored tokens', { usage: { day: UTC_DAY, tokens: -1 } }],
    ['non-finite stored tokens', { usage: { day: UTC_DAY, tokens: Number.NaN } }],
    ['a non-integer stored day', { usage: { day: UTC_DAY + 0.5, tokens: 0 } }],
  ])('is invalid for %s (planTurn then answers with the budget line)', (_, over) => {
    const verdict = budgetVerdict(budget(over));
    expect(verdict).toEqual({ kind: 'invalid' });
    expect(planTurn(input({ budget: verdict }))).toEqual(template('budget'));
  });

  it('accepts the extreme real offsets UTC−12 and UTC+14', () => {
    expect(budgetVerdict(budget({ tzOffsetMin: INPUT_LIMITS.tzOffsetMin })).kind).toBe('ok');
    expect(budgetVerdict(budget({ tzOffsetMin: -12 * 60 })).kind).toBe('ok');
  });

  it('feeds planTurn end to end: a used-up day answers with the template, the next local day plans an LLM turn', () => {
    const usage = { day: UTC_DAY, tokens: DAILY_TOKEN_BUDGET };
    const today = budgetVerdict(budget({ usage }));
    const tomorrow = budgetVerdict(budget({ usage, now: MIDNIGHT_UTC + DAY_MS }));
    expect(planTurn(input({ budget: today }))).toEqual(template('budget'));
    expect(planTurn(input({ budget: tomorrow })).kind).toBe('llm');
  });
});

describe('failureMoment — worker error codes → template line moments (plan M2 Design → Shared)', () => {
  it.each<[TurnFailure, string]>([
    ['provider', 'error'],
    ['auth', 'authError'],
    ['local-down', 'localDown'],
    ['offline', 'offline'],
    ['timeout', 'timeout'],
    ['busy', 'busy'],
    ['model-unavailable', 'modelUnavailable'],
  ])('maps %s to the %s line', (failure, moment) => {
    expect(failureMoment(failure)).toBe(moment);
  });

  it('covers every failure code (TURN_FAILURES lives in content so shared can import it)', () => {
    expect([...TURN_FAILURES].sort()).toEqual([
      'auth',
      'busy',
      'local-down',
      'model-unavailable',
      'offline',
      'provider',
      'timeout',
    ]);
  });

  it('maps an unknown code to the generic error line', () => {
    expect(failureMoment(raw('quota') as TurnFailure)).toBe('error');
  });
});
