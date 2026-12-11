// Turn planner (plan M2 Design → Core `ai/turn.ts`, M2-06; ADR 013 §3 as amended by D-43; D-39, D-40, D-41). Pure:
// main gathers the facts (provider and key state, disclosure, clipboard kind, the history window's taint, the budget
// verdict, the dev features that are on) and runs the plan — a model call, a template line or the disclosure. The step caps, the budget numbers and
// which tool results are untrusted come from `content/ai.ts`, the line moments from `content/lines.ts`. Unknown values
// fail closed: nothing is sent, the smaller cap applies, an unknown taint or tool result still taints.
import {
  BUILTIN_TOOL_RESULT,
  BUILTIN_TOOL_TURN_CAPS,
  CHARS_PER_TOKEN_EST,
  STABLE_PREFIX_TOKENS_EST,
  STEP_CAP,
  STEP_OUTPUT_TOKENS_MAX,
  STEP_TOOL_RESULTS_TOKENS_EST,
  TURN_TOOLS,
  type DevToolId,
  type TurnFailure,
  type TurnToolId,
} from '../../content/ai.ts';
import { INPUT_LIMITS } from '../../content/behavior.ts';
import type { AiLineMoment } from '../../content/lines.ts';
import { localDay } from '../clock.ts';
import type { TaintSource } from '../tools/policy.ts';

/** What the OS clipboard holds when «explain this» reads it (main reads it only on that action, D-39). */
export type ClipboardContent = 'text' | 'empty' | 'not-text';

/**
 * A typed message, the explicit «explain this» chip / tray item (the only path that reads the clipboard), or the CI
 * notice's «Чому червоний?» chip (`explain-ci`: main attaches the tracker's failure, plan M4 Design → Core).
 */
export type TurnTrigger =
  | { readonly kind: 'message' }
  | { readonly kind: 'explain-clipboard'; readonly clipboard: ClipboardContent }
  | { readonly kind: 'explain-ci' };

/** `none`: no provider configured; `no-secrets`: a key is saved but `safeStorage` cannot read it. */
export type ProviderState = 'ready' | 'none' | 'no-secrets';

/**
 * The «what goes to the provider» disclosure (SPEC §6.5). Main stores the acknowledged destination (`settings.json`
 * `ai.disclosureAck` = `destinationOf(baseUrl)`, an origin: scheme + host + port) and passes `acked` only when it is
 * `===` the turn's destination. A loopback destination needs no ack (`acked`), and selecting one stores null, so cloud
 * A → local → A asks again, as does B → A or any change of host, port or scheme. After the user acknowledges, main runs
 * `planTurn` again with a fresh clipboard read and a fresh `budgetVerdict` — it never replays the plan that asked for
 * the disclosure.
 */
export type DisclosureState = 'acked' | 'needed';

/** Whether the turn offers MCP tools (M-MCP; always `none` in M2). It sets the step cap. */
export type McpOffer = 'none' | 'offered';

/**
 * The dev-companion facts that gate the dev tools (SPEC §6.4, §7); main reads them from its settings and the CI
 * tracker at planning time. Anything but a real `true` counts as off (fail closed).
 */
export interface DevOffer {
  /** The CI tracker holds a red run's failure main can read (`get_ci_failure`, and what `explain-ci` attaches). */
  readonly ciFailure: boolean;
  /** The local MCP server is on, so Claude Code can take a handoff (`draft_handoff`). */
  readonly handoff: boolean;
  /** Hooks or the CI watcher is on (`get_dev_status`). */
  readonly status: boolean;
}

export interface TurnInput {
  readonly trigger: TurnTrigger;
  readonly provider: ProviderState;
  readonly disclosure: DisclosureState;
  /** From `budgetVerdict` just before this turn. */
  readonly budget: BudgetVerdict;
  /**
   * Taint of the messages in the trimmed history window (`messages.taint`; unreadable → `external`; «new chat» clears
   * it). It taints from step one (ADR 013 §3).
   */
  readonly historyTaint: readonly TaintSource[];
  readonly mcp: McpOffer;
  readonly dev: DevOffer;
}

/** The line moments a plan can end in without a model call. */
export type PlanMoment = Extract<AiLineMoment, 'noProvider' | 'noSecrets' | 'emptyClipboard' | 'budget'>;

/**
 * The template answers of `explain-ci` without a model call: `ciRed` names the failed job / step (main fills them from
 * the tracker's failure, SPEC §7 «Без LLM — шаблон із назвою job/кроку»), `ciNone` says no red run is known.
 */
export type CiTemplateMoment = 'ciRed' | 'ciNone';

/**
 * Why `ciRed` answered without a model call: the M2 template moment the turn would have ended in, so main can append
 * that moment's explanation line after the CI facts.
 */
export type CiTemplateReason = Extract<PlanMoment, 'noProvider' | 'noSecrets' | 'budget'>;

/** `ciRed` always carries its reason; `ciNone` (nothing to explain, whatever the provider) has none. */
export type CiTemplate =
  | { readonly moment: 'ciRed'; readonly reason: CiTemplateReason }
  | { readonly moment: 'ciNone'; readonly reason: null };

/** Untrusted text main attaches to the turn's first message (D-39); either one taints the turn `external`. */
export type TurnAttachment = 'clipboard' | 'ci-failure';

export type TurnPlan =
  | {
      readonly kind: 'llm';
      /**
       * The tools of step one: always `toolsAfter(taint, availableTools(dev))` minus what the attachment drops (no
       * `draft_handoff` beside attached text, no `get_ci_failure` beside the attached failure). Later steps:
       * `toolsAfter(taintAfterStep(…), tools)` — a step only narrows the turn's set.
       */
      readonly tools: readonly TurnToolId[];
      /** `stepCap(input.mcp)`. */
      readonly maxSteps: number;
      /** `clipboard` only for «explain this» with text on it, `ci-failure` only for `explain-ci` with a failure. */
      readonly attachment: TurnAttachment | null;
      /** `historyTaint` + `external` for an attachment: the policy's start-of-turn taint (tainted = non-empty). */
      readonly taint: readonly TaintSource[];
    }
  /** Answer with `line.<id>.<moment>` (main builds the key with `aiLineKey`); no model call. */
  | { readonly kind: 'template'; readonly moment: PlanMoment }
  /** Answer `explain-ci` with a CI line (main fills the job / step for `ciRed`, then the reason's line); no model call. */
  | ({ readonly kind: 'ci-template' } & CiTemplate)
  /** Show the disclosure first; after the ack main plans the turn again (see `DisclosureState`). */
  | { readonly kind: 'disclose' };

const EXTERNAL: TaintSource = { kind: 'external' };

/** Which `DevOffer` fact turns each dev tool on (plan M4 Design → Core). */
const DEV_TOOL_GATE: Record<DevToolId, keyof DevOffer> = {
  get_dev_status: 'status',
  get_ci_failure: 'ciFailure',
  draft_handoff: 'handoff',
};

const isDevTool = (tool: TurnToolId): tool is DevToolId => Object.hasOwn(DEV_TOOL_GATE, tool);

/**
 * The tools a turn may offer at all, in `TURN_TOOLS` order: every M2 built-in, plus each dev tool whose feature is on.
 * A flag that is not a real `true` (or a missing input) keeps its tool off.
 */
export const availableTools = (dev: DevOffer): TurnToolId[] =>
  // Widened to `| undefined`: a caller bug may pass no input; it must read as «all off», not throw.
  TURN_TOOLS.filter((tool) => !isDevTool(tool) || (dev as DevOffer | undefined)?.[DEV_TOOL_GATE[tool]] === true);

/**
 * Tools a turn with this attachment never offers. Any attachment: no `draft_handoff`, so untrusted attached text (a
 * copied page, a CI log) cannot induce a handoff card the user never asked for (SPEC §6.7: only on the user's
 * request; their next typed turn offers it again, tainted, D-50 Q5). `ci-failure` also drops `get_ci_failure`: the
 * failure is already attached, a second copy would break the tool-result cap and the turn estimate.
 */
const ATTACHMENT_DROPS: Record<TurnAttachment, readonly TurnToolId[]> = {
  clipboard: ['draft_handoff'],
  'ci-failure': ['draft_handoff', 'get_ci_failure'],
};

/** `tools` without what `attachment` (always one `attachmentOf` returned) drops. */
const toolsWith = (attachment: TurnAttachment | null, tools: readonly TurnToolId[]): TurnToolId[] => {
  const drops = attachment === null ? [] : ATTACHMENT_DROPS[attachment];
  return tools.filter((t) => !drops.includes(t));
};

/**
 * The tools for the next step given the taint so far, out of `offered` (the turn's set): all of them while the prompt
 * holds no untrusted text, all but `remember_fact` once anything taints it (an attachment, tainted history, an
 * untrusted built-in result, an MCP result). `draft_handoff` stays: the user approves the exact text and the card
 * carries the tainted badge (D-50 Q5); only an attachment turn drops it (`ATTACHMENT_DROPS`, before this filter). For built-ins any source taints; MCP calls use `decideToolCall`'s per-server
 * rule. One taint definition with the policy: tainted = `taint.length > 0`. Memory facts in the prompt are
 * intentionally not taint: they are saved only in untainted turns and the user can see and edit them.
 */
export const toolsAfter = <T extends TurnToolId>(taint: readonly TaintSource[], offered: readonly T[]): T[] =>
  taint.length > 0 ? offered.filter((t) => t !== 'remember_fact') : [...offered];

/** Is this result outside text? An unknown id is (fail closed). */
const untrustedResult = (tool: TurnToolId): boolean =>
  !Object.hasOwn(BUILTIN_TOOL_RESULT, tool) || BUILTIN_TOOL_RESULT[tool] !== 'trusted';

/**
 * The taint after a completed step: `taint` plus `external` when any of the step's built-in results is untrusted
 * (`BUILTIN_TOOL_RESULT`). Never drops a source. The worker's `prepareStep` offers `toolsAfter` of this (plan M2-16).
 */
export const taintAfterStep = (taint: readonly TaintSource[], completed: readonly TurnToolId[]): TaintSource[] => {
  const adds = completed.some(untrustedResult) && !taint.some((t) => t.kind === 'external');
  return adds ? [...taint, EXTERNAL] : [...taint];
};

const PER_TOOL_CAP: Partial<Record<TurnToolId, number>> = {
  remember_fact: BUILTIN_TOOL_TURN_CAPS.remember,
  draft_handoff: BUILTIN_TOOL_TURN_CAPS.handoff,
};

/**
 * Would one more `tool` call break a per-turn cap (`BUILTIN_TOOL_TURN_CAPS`)? `admitted` = the turn's calls main has
 * already admitted (run), any tool, in any step. Every id counts towards `calls`, an unknown one too.
 */
export const overTurnCap = (admitted: readonly TurnToolId[], tool: TurnToolId): boolean => {
  if (admitted.length >= BUILTIN_TOOL_TURN_CAPS.calls) return true;
  const cap = Object.hasOwn(PER_TOOL_CAP, tool) ? PER_TOOL_CAP[tool] : undefined;
  return cap !== undefined && admitted.filter((t) => t === tool).length >= cap;
};

/** The step cap of a turn: `STEP_CAP.mcp` once MCP tools are offered, else (and for an unknown value) the built-in cap. */
export const stepCap = (mcp: McpOffer): number => (mcp === 'offered' ? STEP_CAP.mcp : STEP_CAP.builtin);

type ProviderMoment = Extract<PlanMoment, 'noProvider' | 'noSecrets'>;

const PROVIDER_MOMENT: Record<ProviderState, ProviderMoment | null> = {
  ready: null,
  'no-secrets': 'noSecrets',
  none: 'noProvider',
};

/** The template answer for a provider that cannot be called; an unknown state counts as no provider. */
const providerMoment = (provider: ProviderState): ProviderMoment | null =>
  Object.hasOwn(PROVIDER_MOMENT, provider) ? PROVIDER_MOMENT[provider] : 'noProvider';

/** Has «explain this» found no text to attach? An unknown clipboard kind has none. */
const clipboardMissing = (trigger: TurnTrigger): boolean =>
  trigger.kind === 'explain-clipboard' && trigger.clipboard !== 'text';

const ATTACHMENT: Partial<Record<TurnTrigger['kind'], TurnAttachment>> = {
  'explain-clipboard': 'clipboard',
  'explain-ci': 'ci-failure',
};

/** The trigger's attachment; a plain message (and an unknown trigger) has none. */
const attachmentOf = (trigger: TurnTrigger): TurnAttachment | null =>
  (Object.hasOwn(ATTACHMENT, trigger.kind) ? ATTACHMENT[trigger.kind] : undefined) ?? null;

/**
 * `explain-ci` answered without a model call: `ciNone` when no failure is known (nothing to explain, whatever the
 * provider), `ciRed` when one is but no call can be made: the template still names the failed job / step, and the
 * reason is the M2 moment in the M2 order (no provider / an unreadable key, then the budget, `invalid` included).
 * Null = go on to the disclosure and the model call.
 */
const ciTemplate = (input: TurnInput): CiTemplate | null => {
  // Widened as in `availableTools`: a missing input means no failure.
  if ((input.dev as DevOffer | undefined)?.ciFailure !== true) return { moment: 'ciNone', reason: null };
  const providerLine = providerMoment(input.provider);
  if (providerLine !== null) return { moment: 'ciRed', reason: providerLine };
  if (input.budget.kind !== 'ok') return { moment: 'ciRed', reason: 'budget' };
  return null;
};

/**
 * Plan one user turn. Order: provider (nothing could be sent) → empty clipboard → budget (both answer without a call)
 * → disclosure (asked right before the first call) → model call. `explain-ci` answers its own templates first
 * (`ciTemplateMoment`), then the disclosure.
 */
export const planTurn = (input: TurnInput): TurnPlan => {
  if (input.trigger.kind === 'explain-ci') {
    const template = ciTemplate(input);
    if (template !== null) return { kind: 'ci-template', ...template };
  }
  const providerLine = providerMoment(input.provider);
  if (providerLine !== null) return { kind: 'template', moment: providerLine };
  if (clipboardMissing(input.trigger)) return { kind: 'template', moment: 'emptyClipboard' };
  // `invalid` keeps the fail-closed budget line too.
  if (input.budget.kind !== 'ok') return { kind: 'template', moment: 'budget' };
  if (input.disclosure !== 'acked') return { kind: 'disclose' };

  const attachment = attachmentOf(input.trigger);
  const taint = attachment === null ? [...input.historyTaint] : [...input.historyTaint, EXTERNAL];
  const tools = toolsAfter(taint, toolsWith(attachment, availableTools(input.dev)));
  return { kind: 'llm', tools, maxSteps: stepCap(input.mcp), attachment, taint };
};

// --- Budget (D-41) ---

/** Tokens of `chars` characters of text, rounded up (`CHARS_PER_TOKEN_EST`); also the history trim (`main/ai/prompt.ts`). */
export const tokensOf = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN_EST);

export interface TurnEstimateInput {
  /** The turn's step cap (`stepCap(mcp)`). */
  readonly maxSteps: number;
  /** Estimated tokens of the trimmed history window (≤ `HISTORY_MAX_TOKENS`). */
  readonly historyTokens: number;
  /** Characters of the turn's new prompt text: the user's message, memory facts and the state summary. */
  readonly messageChars: number;
  /** Characters of the clipboard attachment (0 without one). */
  readonly attachmentChars: number;
}

/**
 * One turn's token estimate (D-41).
 * - `total`, reserved before the turn starts: every step re-sends the stable prefix, the history, the new text and
 *   the earlier tool results, and may produce up to `STEP_OUTPUT_TOKENS_MAX`: `maxSteps × (STABLE_PREFIX_TOKENS_EST +
 *   history + tokens(message + attachment) + STEP_TOOL_RESULTS_TOKENS_EST + STEP_OUTPUT_TOKENS_MAX)`.
 * - `stepInput`: the input one step sends — `first` (step 0: prefix + history + new text) and `later` (steps ≥ 1:
 *   plus `STEP_TOOL_RESULTS_TOKENS_EST`). Main charges it for a step that started but never reported its usage
 *   (`chargeUnfinished`, M2-18 review).
 * A corrupt input gives non-finite amounts, which `budgetVerdict` reports as `invalid`.
 */
export interface TurnEstimate {
  readonly total: number;
  readonly stepInput: { readonly first: number; readonly later: number };
}

const NOT_AN_ESTIMATE: TurnEstimate = {
  total: Number.POSITIVE_INFINITY,
  stepInput: { first: Number.POSITIVE_INFINITY, later: Number.POSITIVE_INFINITY },
};

export const turnEstimate = (input: TurnEstimateInput): TurnEstimate => {
  const amounts = [input.historyTokens, input.messageChars, input.attachmentChars];
  if (!Number.isInteger(input.maxSteps) || input.maxSteps < 1 || !amounts.every(isAmount)) return NOT_AN_ESTIMATE;
  const first =
    STABLE_PREFIX_TOKENS_EST + input.historyTokens + tokensOf(input.messageChars) + tokensOf(input.attachmentChars);
  const later = first + STEP_TOOL_RESULTS_TOKENS_EST;
  return { total: input.maxSteps * (later + STEP_OUTPUT_TOKENS_MAX), stepInput: { first, later } };
};

/** The stored token counter of one local day (`day` = `localDay`, whole days since 1970-01-01 local time). */
export interface DailyUsage {
  readonly day: number;
  /**
   * `inputTokens` (total, cached included) + `outputTokens` (reasoning included); one counter = the sum over all
   * providers for the local day (main sums today's `usage_daily` rows).
   */
  readonly tokens: number;
}

export interface BudgetInput {
  /** Today's counter: the sum of every provider's `usage_daily` row for today's local day, or null before any. */
  readonly usage: DailyUsage | null;
  /**
   * Tokens per local day: the user's setting (≥ `DAILY_BUDGET_MIN`, default `DAILY_TOKEN_BUDGET`; there is no "off").
   * A smaller value still gets a verdict (0 admits no call), it is just never stored.
   */
  readonly limit: number;
  /** The whole turn's reservation: `turnEstimate(…).total` (≥ 0). */
  readonly estimate: number;
  /** Wall-clock UTC ms, sampled together with `tzOffsetMin`. */
  readonly now: number;
  /** Local − UTC in minutes for this `now` (main passes a fresh `-new Date(now).getTimezoneOffset()`, DST-aware). */
  readonly tzOffsetMin: number;
}

/**
 * `ok`: the turn fits; `over`: the budget is used up or this turn would cross it; `invalid`: a corrupt input — a
 * programming error main must log; `planTurn` answers it with the fail-closed `budget` line. `day` is the local day to
 * count the turn's tokens under.
 */
export type BudgetVerdict =
  | { readonly kind: 'ok'; readonly day: number; readonly usedToday: number; readonly remaining: number }
  | { readonly kind: 'over'; readonly day: number; readonly usedToday: number }
  | { readonly kind: 'invalid' };

function isAmount(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

const isInvalid = (input: BudgetInput): boolean =>
  !Number.isFinite(input.now) ||
  !Number.isFinite(input.tzOffsetMin) ||
  Math.abs(input.tzOffsetMin) > INPUT_LIMITS.tzOffsetMin ||
  !isAmount(input.limit) ||
  !isAmount(input.estimate) ||
  (input.usage !== null && (!Number.isInteger(input.usage.day) || !isAmount(input.usage.tokens)));

/**
 * Check the daily token budget before a turn. The counter rolls over at local midnight: tokens stored under any other
 * day do not count — yesterday's, and also a later day's after the clock stepped back (accepted: the budget is the
 * user's own cost limit, not a security boundary). Main reads today's row and counts the turn's tokens under
 * `verdict.day`; it never recomputes the day.
 */
export const budgetVerdict = (input: BudgetInput): BudgetVerdict => {
  if (isInvalid(input)) return { kind: 'invalid' };
  const day = localDay(input.now, input.tzOffsetMin);
  const usedToday = input.usage?.day === day ? input.usage.tokens : 0;
  if (usedToday >= input.limit || usedToday + input.estimate > input.limit) return { kind: 'over', day, usedToday };
  return { kind: 'ok', day, usedToday, remaining: input.limit - usedToday };
};

// --- Failures (plan M2 Design → Shared, template line moments; the codes are `TURN_FAILURES` in content) ---

export type FailureMoment = Extract<
  AiLineMoment,
  'error' | 'authError' | 'localDown' | 'offline' | 'timeout' | 'busy' | 'modelUnavailable'
>;

const FAILURE_MOMENT: Record<TurnFailure, FailureMoment> = {
  provider: 'error',
  auth: 'authError',
  'local-down': 'localDown',
  offline: 'offline',
  timeout: 'timeout',
  busy: 'busy',
  'model-unavailable': 'modelUnavailable',
};

/** The template line moment for a failed turn; an unknown code gets the generic `error` line. */
export const failureMoment = (failure: TurnFailure): FailureMoment =>
  Object.hasOwn(FAILURE_MOMENT, failure) ? FAILURE_MOMENT[failure] : 'error';
