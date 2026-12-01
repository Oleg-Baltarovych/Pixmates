// Turn planner (plan M2 Design → Core `ai/turn.ts`, M2-06; ADR 013 §3 as amended by D-43; D-39, D-40, D-41). Pure:
// main gathers the facts (provider and key state, disclosure, clipboard kind, the history window's taint, the budget
// verdict) and runs the plan — a model call, a template line or the disclosure. The step caps and the budget come from
// `content/ai.ts`, the line moments from `content/lines.ts`. Unknown values fail closed: nothing is sent, the smaller
// cap applies, an unknown taint still taints.
import { BUILTIN_TOOLS, STEP_CAP, type BuiltinToolId } from '../../content/ai.ts';
import { INPUT_LIMITS } from '../../content/behavior.ts';
import type { AiLineMoment } from '../../content/lines.ts';
import { localDay } from '../clock.ts';
import type { TaintSource } from '../tools/policy.ts';

/** What the OS clipboard holds when «explain this» reads it (main reads it only on that action, D-39). */
export type ClipboardContent = 'text' | 'empty' | 'not-text';

/** A typed message, or the explicit «explain this» chip / tray item, the only path that reads the clipboard. */
export type TurnTrigger =
  { readonly kind: 'message' } | { readonly kind: 'explain-clipboard'; readonly clipboard: ClipboardContent };

/** `none`: no provider configured; `no-secrets`: a key is saved but `safeStorage` cannot read it. */
export type ProviderState = 'ready' | 'none' | 'no-secrets';

/** The one-time «what goes to the provider» disclosure (SPEC §6.5). */
export type DisclosureState = 'acked' | 'needed';

/** Whether the turn offers MCP tools (M-MCP; always `none` in M2). It sets the step cap. */
export type McpOffer = 'none' | 'offered';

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
}

/** The line moments a plan can end in without a model call. */
export type PlanMoment = Extract<AiLineMoment, 'noProvider' | 'noSecrets' | 'emptyClipboard' | 'budget'>;

export type TurnPlan =
  | {
      readonly kind: 'llm';
      /** Tools offered from step one; main recomputes them with `toolsAfter` as results add taint. */
      readonly tools: readonly BuiltinToolId[];
      readonly maxSteps: number;
      /** True only for «explain this» with text on the clipboard. */
      readonly attachClipboard: boolean;
      /** `historyTaint` + `external` for a clipboard attachment: the policy's start-of-turn taint (tainted = non-empty). */
      readonly taint: readonly TaintSource[];
    }
  /** Answer with `line.<id>.<moment>` (main builds the key with `aiLineKey`); no model call. */
  | { readonly kind: 'template'; readonly moment: PlanMoment }
  /** Show the disclosure first; the turn runs after the user acknowledges it. */
  | { readonly kind: 'disclose' };

const EXTERNAL: TaintSource = { kind: 'external' };

/**
 * The tools for the next step given the taint so far: every built-in while the prompt holds no untrusted text, all but
 * `remember_fact` once anything taints it (a clipboard attachment, tainted history, a result carrying names that main
 * records as `external`, an MCP result). One taint definition with the policy: tainted = `taint.length > 0`.
 */
export const toolsAfter = (taint: readonly TaintSource[]): readonly BuiltinToolId[] =>
  taint.length > 0 ? BUILTIN_TOOLS.filter((t) => t !== 'remember_fact') : [...BUILTIN_TOOLS];

const providerMoment = (provider: ProviderState): PlanMoment | null => {
  switch (provider) {
    case 'ready':
      return null;
    case 'no-secrets':
      return 'noSecrets';
    case 'none':
    default:
      return 'noProvider';
  }
};

/** Has «explain this» found no text to attach? An unknown clipboard kind has none. */
const clipboardMissing = (trigger: TurnTrigger): boolean =>
  trigger.kind === 'explain-clipboard' && trigger.clipboard !== 'text';

/**
 * Plan one user turn. Order: provider (nothing could be sent) → empty clipboard → budget (both answer without a call)
 * → disclosure (asked right before the first call) → model call.
 */
export const planTurn = (input: TurnInput): TurnPlan => {
  const providerLine = providerMoment(input.provider);
  if (providerLine !== null) return { kind: 'template', moment: providerLine };
  if (clipboardMissing(input.trigger)) return { kind: 'template', moment: 'emptyClipboard' };
  if (input.budget.kind !== 'ok') return { kind: 'template', moment: 'budget' };
  if (input.disclosure !== 'acked') return { kind: 'disclose' };

  const attachClipboard = input.trigger.kind === 'explain-clipboard';
  const taint = attachClipboard ? [...input.historyTaint, EXTERNAL] : [...input.historyTaint];
  return {
    kind: 'llm',
    tools: toolsAfter(taint),
    maxSteps: input.mcp === 'offered' ? STEP_CAP.mcp : STEP_CAP.builtin,
    attachClipboard,
    taint,
  };
};

// --- Budget (D-41) ---

/** The stored token counter of one local day (`day` = `localDay`, whole days since 1970-01-01 local time). */
export interface DailyUsage {
  readonly day: number;
  /** Input + output (reasoning included) + cache-read tokens counted that day. */
  readonly tokens: number;
}

export interface BudgetInput {
  /** The latest stored counter, or null before the first counted call. */
  readonly usage: DailyUsage | null;
  /** Tokens per local day (the user's setting, default `DAILY_TOKEN_BUDGET`); 0 = no model calls. */
  readonly limit: number;
  /** Main's estimate of this call's tokens (≥ 0). */
  readonly estimate: number;
  /** Wall-clock UTC ms. */
  readonly now: number;
  /** Local − UTC in minutes (main passes `-getTimezoneOffset()` for `now`). */
  readonly tzOffsetMin: number;
}

/**
 * `ok`: the call fits; `over`: the budget is used up or this call would cross it; `invalid`: a corrupt input (a
 * programming error in main), treated as `over` by `planTurn`. `day` is the local day to count the call under.
 */
export type BudgetVerdict =
  | { readonly kind: 'ok'; readonly day: number; readonly usedToday: number; readonly remaining: number }
  | { readonly kind: 'over'; readonly day: number; readonly usedToday: number }
  | { readonly kind: 'invalid' };

const isAmount = (n: number): boolean => Number.isFinite(n) && n >= 0;

const isInvalid = (input: BudgetInput): boolean =>
  !Number.isFinite(input.now) ||
  !Number.isFinite(input.tzOffsetMin) ||
  Math.abs(input.tzOffsetMin) > INPUT_LIMITS.tzOffsetMin ||
  !isAmount(input.limit) ||
  !isAmount(input.estimate) ||
  (input.usage !== null && (!Number.isInteger(input.usage.day) || !isAmount(input.usage.tokens)));

/**
 * Check the daily token budget before a call. The counter rolls over at local midnight: tokens stored under any other
 * day (yesterday, or a later day after the clock stepped back) do not count.
 */
export const budgetVerdict = (input: BudgetInput): BudgetVerdict => {
  if (isInvalid(input)) return { kind: 'invalid' };
  const day = localDay(input.now, input.tzOffsetMin);
  const usedToday = input.usage?.day === day ? input.usage.tokens : 0;
  if (usedToday >= input.limit || usedToday + input.estimate > input.limit) return { kind: 'over', day, usedToday };
  return { kind: 'ok', day, usedToday, remaining: input.limit - usedToday };
};

// --- Failures (plan M2 Design → Shared, template line moments) ---

/**
 * Why a turn ended without a model answer, as the worker reports it (M2-08 / M2-16 reuse these codes):
 * `provider` = a transient provider error; `auth` = key invalid / revoked, billing or spend limit; `local-down` = the
 * local server is not running or the model is not pulled; `offline` = no network; `timeout` = the answer was too slow.
 */
export const TURN_FAILURES = ['provider', 'auth', 'local-down', 'offline', 'timeout'] as const;
export type TurnFailure = (typeof TURN_FAILURES)[number];

export type FailureMoment = Extract<AiLineMoment, 'error' | 'authError' | 'localDown' | 'offline' | 'timeout'>;

/** The template line moment for a failed turn; an unknown code gets the generic `error` line. */
export const failureMoment = (failure: TurnFailure): FailureMoment => {
  switch (failure) {
    case 'auth':
      return 'authError';
    case 'local-down':
      return 'localDown';
    case 'offline':
      return 'offline';
    case 'timeout':
      return 'timeout';
    case 'provider':
    default:
      return 'error';
  }
};
