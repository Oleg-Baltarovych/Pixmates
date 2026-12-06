import { describe, expect, it } from 'vitest';
import {
  BUILTIN_TOOL_RESULT,
  BUILTIN_TOOL_TURN_CAPS,
  BUILTIN_TOOLS,
  DAILY_TOKEN_BUDGET,
  DEV_TOOLS,
  STEP_CAP,
  TURN_TOOLS,
  type TurnToolId,
} from '../../../src/content/ai.ts';
import { DRAFT_HANDOFF_PER_TURN } from '../../../src/content/dev.ts';
import {
  availableTools,
  overTurnCap,
  planTurn,
  taintAfterStep,
  toolsAfter,
  type BudgetVerdict,
  type DevOffer,
  type ProviderState,
  type TurnInput,
  type TurnPlan,
} from '../../../src/core/ai/turn.ts';
import { decideToolCall, type TaintSource } from '../../../src/core/tools/policy.ts';

// Plan M4 Design → Core `ai/turn.ts` (M4-06): the `dev` input, the «Чому червоний?» trigger `explain-ci` (the failure
// is attached like the clipboard, D-39, and taints `external`), the template answers `ciRed` / `ciNone`, dev tool
// gating, result trust and the `draft_handoff` cap. SPEC §6.4, §7; D-50 Q5 (`draft_handoff` in tainted turns).

const DAY = 20_000;
const OK_BUDGET: BudgetVerdict = { kind: 'ok', day: DAY, usedToday: 0, remaining: DAILY_TOKEN_BUDGET };
const OVER_BUDGET: BudgetVerdict = { kind: 'over', day: DAY, usedToday: DAILY_TOKEN_BUDGET };
const EXTERNAL: TaintSource = { kind: 'external' };
const HISTORY_CAL: TaintSource = { kind: 'history', serverId: 'cal' };

const NO_DEV: DevOffer = { ciFailure: false, handoff: false, status: false };
const ALL_DEV: DevOffer = { ciFailure: true, handoff: true, status: true };
const dev = (over: Partial<DevOffer>): DevOffer => ({ ...NO_DEV, ...over });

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

const EXPLAIN_CI: TurnInput['trigger'] = { kind: 'explain-ci' };
/** «Чому червоний?» with a red run's failure in main's tracker. */
const explainCi = (over: Partial<TurnInput> = {}): TurnInput =>
  input({ trigger: EXPLAIN_CI, dev: dev({ ciFailure: true, status: true }), ...over });

const llm = (plan: TurnPlan): Extract<TurnPlan, { kind: 'llm' }> => {
  if (plan.kind !== 'llm') throw new Error(`expected an llm plan, got ${JSON.stringify(plan)}`);
  return plan;
};
const ciNone = { kind: 'ci-template', moment: 'ciNone', reason: null };
const ciRed = (reason: 'noProvider' | 'noSecrets' | 'budget') => ({ kind: 'ci-template', moment: 'ciRed', reason });
/** `TURN_TOOLS` without the given tools, in order. */
const without = (...tools: TurnToolId[]): TurnToolId[] => TURN_TOOLS.filter((t) => !tools.includes(t));

/** A deliberately invalid value a buggy caller could pass despite the types (fail-closed tests). */
const raw = (value: unknown): unknown => value;

describe('availableTools — dev tool gating (plan M4 Design → Core)', () => {
  it('offers only the M2 built-ins with every dev feature off', () => {
    expect(availableTools(NO_DEV)).toEqual(BUILTIN_TOOLS);
  });

  it('offers get_ci_failure only with a failure to read', () => {
    expect(availableTools(dev({ ciFailure: true }))).toEqual([...BUILTIN_TOOLS, 'get_ci_failure']);
    expect(availableTools(dev({ status: true, handoff: true }))).not.toContain('get_ci_failure');
  });

  it('offers get_dev_status only with hooks or the CI watcher on', () => {
    expect(availableTools(dev({ status: true }))).toEqual([...BUILTIN_TOOLS, 'get_dev_status']);
    expect(availableTools(dev({ ciFailure: true, handoff: true }))).not.toContain('get_dev_status');
  });

  it('offers draft_handoff only with the MCP server on', () => {
    expect(availableTools(dev({ handoff: true }))).toEqual([...BUILTIN_TOOLS, 'draft_handoff']);
    expect(availableTools(dev({ ciFailure: true, status: true }))).not.toContain('draft_handoff');
  });

  it('offers every tool, in the fixed TURN_TOOLS order, with every feature on', () => {
    expect(availableTools(ALL_DEV)).toEqual(TURN_TOOLS);
    expect(TURN_TOOLS).toEqual([...BUILTIN_TOOLS, ...DEV_TOOLS]);
  });

  it('treats a non-boolean flag as off (fail closed)', () => {
    const odd = { ciFailure: raw('yes'), handoff: raw(1), status: raw(null) } as DevOffer;
    expect(availableTools(odd)).toEqual(BUILTIN_TOOLS);
  });

  it('treats a missing dev input as every feature off (fail closed)', () => {
    expect(availableTools(raw(undefined) as DevOffer)).toEqual(BUILTIN_TOOLS);
  });

  it('returns a fresh array', () => {
    expect(availableTools(NO_DEV)).not.toBe(BUILTIN_TOOLS);
  });
});

describe('planTurn — dev tools in a typed turn', () => {
  it('plans the M2 tool set when no dev feature is on', () => {
    expect(llm(planTurn(input())).tools).toEqual(BUILTIN_TOOLS);
  });

  it('offers the gated dev tools in a clean typed turn, with no attachment and no taint', () => {
    const plan = llm(planTurn(input({ dev: ALL_DEV })));
    expect(plan.tools).toEqual(TURN_TOOLS);
    expect(plan.attachment).toBeNull();
    expect(plan.taint).toEqual([]);
  });

  it('keeps draft_handoff in a tainted turn and drops only remember_fact (D-50 Q5)', () => {
    const plan = llm(planTurn(input({ dev: ALL_DEV, historyTaint: [EXTERNAL] })));
    expect(plan.tools).toEqual(TURN_TOOLS.filter((t) => t !== 'remember_fact'));
  });

  it('equals toolsAfter over the gated set for the plan’s taint', () => {
    const offer = dev({ handoff: true, status: true });
    const plan = llm(planTurn(input({ dev: offer, historyTaint: [HISTORY_CAL] })));
    expect(plan.tools).toEqual(toolsAfter(plan.taint, availableTools(offer)));
  });

  it('gates the tools of an «explain this» turn too: no draft_handoff beside the attached text (SPEC §6.7)', () => {
    const plan = llm(planTurn(input({ trigger: { kind: 'explain-clipboard', clipboard: 'text' }, dev: ALL_DEV })));
    expect(plan.attachment).toBe('clipboard');
    expect(plan.tools).toEqual(without('remember_fact', 'draft_handoff'));
  });

  it('keeps every dev tool off in an «explain this» turn with no dev feature on', () => {
    const plan = llm(planTurn(input({ trigger: { kind: 'explain-clipboard', clipboard: 'text' } })));
    expect(plan.tools).toEqual(BUILTIN_TOOLS.filter((t) => t !== 'remember_fact'));
  });
});

describe('planTurn — «Чому червоний?» (explain-ci)', () => {
  it('attaches the failure and taints the turn external, like the clipboard (D-39)', () => {
    const plan = llm(planTurn(explainCi()));
    expect(plan.attachment).toBe('ci-failure');
    expect(plan.taint).toEqual([EXTERNAL]);
    expect(plan.maxSteps).toBe(STEP_CAP.builtin);
  });

  it('offers neither remember_fact, draft_handoff nor get_ci_failure in an explain-ci turn', () => {
    // The log is untrusted (no memory write), a log must not induce a handoff the user never asked for (SPEC §6.7),
    // and the failure is already attached (a second copy would break the tool-result cap and the estimate).
    const plan = llm(planTurn(explainCi({ dev: ALL_DEV })));
    expect(plan.tools).toEqual(without('remember_fact', 'draft_handoff', 'get_ci_failure'));
  });

  it('offers draft_handoff again in the user’s next typed turn, the history tainted by the log (D-50 Q5)', () => {
    const ci = llm(planTurn(explainCi({ dev: ALL_DEV })));
    const next = llm(planTurn(input({ dev: ALL_DEV, historyTaint: ci.taint })));
    expect(next.attachment).toBeNull();
    expect(next.taint).toEqual([EXTERNAL]);
    expect(next.tools).toEqual(without('remember_fact'));
  });

  it('carries the history taint and adds external', () => {
    expect(llm(planTurn(explainCi({ historyTaint: [HISTORY_CAL] }))).taint).toEqual([HISTORY_CAL, EXTERNAL]);
  });

  it('answers ciNone without a failure, before any provider, budget or disclosure check', () => {
    expect(planTurn(input({ trigger: EXPLAIN_CI }))).toEqual(ciNone);
    expect(
      planTurn(input({ trigger: EXPLAIN_CI, provider: 'none', disclosure: 'needed', budget: { kind: 'invalid' } })),
    ).toEqual(ciNone);
  });

  it('answers ciNone for a non-boolean failure flag (fail closed: nothing is attached)', () => {
    const plan = planTurn(input({ trigger: EXPLAIN_CI, dev: { ...NO_DEV, ciFailure: raw('yes') as boolean } }));
    expect(plan).toEqual(ciNone);
  });

  it('answers the ciRed template (job / step named by main) with the provider reason when no call can be made', () => {
    expect(planTurn(explainCi({ provider: 'none' }))).toEqual(ciRed('noProvider'));
    expect(planTurn(explainCi({ provider: 'no-secrets' }))).toEqual(ciRed('noSecrets'));
    expect(planTurn(explainCi({ provider: raw('maybe') as ProviderState }))).toEqual(ciRed('noProvider'));
  });

  it('answers the ciRed template with the budget reason instead of the budget line (no call, the facts still help)', () => {
    expect(planTurn(explainCi({ budget: OVER_BUDGET }))).toEqual(ciRed('budget'));
    expect(planTurn(explainCi({ budget: { kind: 'invalid' } }))).toEqual(ciRed('budget'));
  });

  it('gives the provider reason before the budget one, as the M2 template order does', () => {
    expect(planTurn(explainCi({ provider: 'no-secrets', budget: OVER_BUDGET }))).toEqual(ciRed('noSecrets'));
  });

  it('answers the ciRed template without asking for the disclosure when no provider is set', () => {
    expect(planTurn(explainCi({ provider: 'none', disclosure: 'needed' }))).toEqual(ciRed('noProvider'));
  });

  it('asks for the disclosure before the failure is sent to a provider', () => {
    expect(planTurn(explainCi({ disclosure: 'needed' }))).toEqual({ kind: 'disclose' });
  });

  it('keeps the M2 failure lines for a typed turn with a failure known', () => {
    expect(planTurn(input({ dev: ALL_DEV, provider: 'none' }))).toEqual({ kind: 'template', moment: 'noProvider' });
    expect(planTurn(input({ dev: ALL_DEV, budget: OVER_BUDGET }))).toEqual({ kind: 'template', moment: 'budget' });
  });
});

describe('taintAfterStep — dev tool results (BUILTIN_TOOL_RESULT)', () => {
  it('marks the CI failure (log tail, job / step names) and the dev status (tool names, branch) untrusted', () => {
    expect(BUILTIN_TOOL_RESULT.get_ci_failure).toBe('untrusted');
    expect(BUILTIN_TOOL_RESULT.get_dev_status).toBe('untrusted');
    expect(taintAfterStep([], ['get_ci_failure'])).toEqual([EXTERNAL]);
    expect(taintAfterStep([], ['get_dev_status'])).toEqual([EXTERNAL]);
  });

  it('keeps a turn clean after draft_handoff (main answers fixed text, never the draft read back)', () => {
    expect(BUILTIN_TOOL_RESULT.draft_handoff).toBe('trusted');
    expect(taintAfterStep([], ['draft_handoff'])).toEqual([]);
  });

  it('drops remember_fact after a dev status step of a clean turn', () => {
    const plan = llm(planTurn(input({ dev: dev({ status: true }) })));
    expect(plan.tools).toContain('remember_fact');
    expect(toolsAfter(taintAfterStep(plan.taint, ['get_dev_status']), plan.tools)).not.toContain('remember_fact');
  });
});

describe('overTurnCap — per-turn call caps (BUILTIN_TOOL_TURN_CAPS)', () => {
  const times = (tool: TurnToolId, n: number): TurnToolId[] => Array.from({ length: n }, () => tool);

  it('caps draft_handoff at DRAFT_HANDOFF_PER_TURN (1) per turn', () => {
    expect(DRAFT_HANDOFF_PER_TURN).toBe(1);
    expect(BUILTIN_TOOL_TURN_CAPS.handoff).toBe(DRAFT_HANDOFF_PER_TURN);
    expect(overTurnCap([], 'draft_handoff')).toBe(false);
    expect(overTurnCap(['draft_handoff'], 'draft_handoff')).toBe(true);
  });

  it('does not count other tools against the draft_handoff cap', () => {
    expect(overTurnCap(['get_ci_failure', 'get_dev_status', 'remember_fact'], 'draft_handoff')).toBe(false);
  });

  it('caps remember_fact at BUILTIN_TOOL_TURN_CAPS.remember', () => {
    const cap = BUILTIN_TOOL_TURN_CAPS.remember;
    expect(overTurnCap(times('remember_fact', cap - 1), 'remember_fact')).toBe(false);
    expect(overTurnCap(times('remember_fact', cap), 'remember_fact')).toBe(true);
    expect(overTurnCap(times('remember_fact', cap), 'get_ci_failure')).toBe(false);
  });

  it('caps all calls of a turn at BUILTIN_TOOL_TURN_CAPS.calls, dev tools included', () => {
    const cap = BUILTIN_TOOL_TURN_CAPS.calls;
    expect(overTurnCap(times('get_dev_status', cap - 1), 'get_ci_failure')).toBe(false);
    expect(overTurnCap(times('get_dev_status', cap), 'get_ci_failure')).toBe(true);
    expect(overTurnCap(times('get_network_status', cap), 'draft_handoff')).toBe(true);
  });

  it('counts an unknown admitted id against the call cap (fail closed)', () => {
    const cap = BUILTIN_TOOL_TURN_CAPS.calls;
    expect(overTurnCap(times(raw('read_inbox') as TurnToolId, cap), 'get_disk_usage')).toBe(true);
  });
});

describe('decideToolCall — dev tools are built-ins (SPEC §6.4)', () => {
  it('runs every dev tool in a clean step', () => {
    for (const tool of DEV_TOOLS)
      expect(decideToolCall({ source: 'builtin', tool, taint: [] })).toEqual({ kind: 'run' });
  });

  it('runs draft_handoff in a tainted step: the user’s «Передати» decides, with the badge (D-50 Q5)', () => {
    for (const taint of [[EXTERNAL], [HISTORY_CAL], [{ kind: 'mcp-result', serverId: 'gh' }]] as TaintSource[][]) {
      expect(decideToolCall({ source: 'builtin', tool: 'draft_handoff', taint })).toEqual({ kind: 'run' });
    }
  });
});
