// Tool-call policy (ADR 013 §3, §5 as amended by D-43; plan M2 Design → Core, D-35). Pure: the AI SDK `toolApproval`
// function in main only calls this; time enters as `now`, the limits come from `content/ai.ts`. A call to a
// user-connected MCP tool is untrusted, its server's hints are read fail-closed, and nothing is auto-approved by default.
import { MCP_LIMITS, TURN_TOOLS, type TurnToolId } from '../../content/ai.ts';

/** Per-tool mode the user sets (ADR 013 §3). A newly discovered tool is `off`; enabling it sets `ask`. */
export type ToolMode = 'off' | 'ask' | 'auto';

const MODES: readonly string[] = ['off', 'ask', 'auto'] satisfies readonly ToolMode[];

/**
 * Untrusted text in the prompt of the current step. Main takes this snapshot at step start: the turn's external text,
 * the taint of the history window and the results of the turn's *completed* steps — never the current step's
 * parallel siblings (the model chose their arguments before any of them returned).
 * - `external`: clipboard, a window title, a hook payload, a built-in result carrying names — this turn or history;
 *   foreign to every server;
 * - `history`: an MCP result, or a reply built on one, in the history window (`messages.taint`);
 * - `mcp-result`: a result of a completed earlier step of this turn.
 *
 * `serverId` is main's registry id (a UUID created when the server is added), never a tool name, namespace,
 * the server's self-reported name or model output.
 */
export type TaintSource =
  | { readonly kind: 'external' }
  | { readonly kind: 'history'; readonly serverId: string }
  | { readonly kind: 'mcp-result'; readonly serverId: string };

/**
 * The tool's MCP annotations exactly as the server sent them. Values are untrusted and unvalidated: `toolHints`
 * reads them fail-closed.
 */
export interface ToolAnnotations {
  readonly readOnlyHint?: unknown;
  readonly destructiveHint?: unknown;
  readonly openWorldHint?: unknown;
}

export interface ToolHints {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly openWorld: boolean;
}

/**
 * A built-in tool call. Built-ins run without confirmation: this relies on the CLAUDE.md rule that they are read-only
 * or in-app actions (no shell, process kill or file writes), and built-in turns are bounded by `STEP_CAP.builtin`, not
 * per-call caps. The one exception is `remember_fact`, which writes memory: in a tainted step it is denied
 * (`tainted-memory`), the run-time backstop for `toolsAfter` no longer offering it (D-40, D-43). For built-ins any
 * taint source counts; there is no same-server exemption. The dev tools of M4 are built-ins too (SPEC §6.4):
 * `draft_handoff` runs in a tainted step, since only the user's «Передати» hands the draft over (D-50 Q5).
 */
export interface BuiltinCall {
  readonly source: 'builtin';
  readonly tool: TurnToolId;
  /** The same step-start snapshot as `McpCall.taint` (`core/ai/turn.ts` `taintAfterStep` adds built-in results). */
  readonly taint: readonly TaintSource[];
}

export interface McpCall {
  readonly source: 'mcp';
  /** Main's registry id of the server (see `TaintSource`). */
  readonly serverId: string;
  readonly mode: ToolMode;
  readonly annotations: ToolAnnotations;
  /** Snapshot taken at step start (see `TaintSource`). */
  readonly taint: readonly TaintSource[];
  /** AI SDK `stepNumber === 0`, derived by main, never from model output. */
  readonly firstStep: boolean;
  /**
   * MCP calls ADMITTED in this turn across all servers: decided `run`, or `ask` and then approved, including parallel
   * siblings still pending. A denied or expired call does not count.
   */
  readonly callsThisTurn: number;
  /**
   * Start times of this server's admitted calls (same counting as `callsThisTurn`), in main's monotonic milliseconds
   * (`performance.now()`), never wall time. Main prunes entries older than 60 s.
   */
  readonly serverCallTimes: readonly number[];
  /** Main's monotonic milliseconds, the same clock as `serverCallTimes` (not the behaviour engine's wall-clock `now`). */
  readonly now: number;
}

export type ToolCallInput = BuiltinCall | McpCall;

export type AskReason = 'mode-ask' | 'not-read-only' | 'destructive' | 'tainted';
export type DenyReason = 'tool-off' | 'turn-cap' | 'server-rate' | 'tainted-memory' | 'invalid';

/**
 * `deny invalid` is a programming error in main: main logs it and the model gets the generic denied result. The UI's
 * red "destructive / not read-only" tag derives from `toolHints`, not from the decision reason.
 */
export type ToolCallDecision =
  | { readonly kind: 'run' }
  | { readonly kind: 'ask'; readonly reason: AskReason }
  | { readonly kind: 'deny'; readonly reason: DenyReason };

/** The rate window of `MCP_LIMITS.callsPerServerPerMin` (a unit conversion). */
const MINUTE_MS = 60_000;

const RUN: ToolCallDecision = { kind: 'run' };
const ask = (reason: AskReason): ToolCallDecision => ({ kind: 'ask', reason });
const deny = (reason: DenyReason): ToolCallDecision => ({ kind: 'deny', reason });

/**
 * The server's hints with the MCP defaults applied, fail-closed: only a real `true` claims read-only and only a real
 * `false` claims closed-world; a writer is destructive unless it says `destructiveHint: false` (the spec default `true`
 * matters only when the tool is not read-only). Also feeds the UI's red tag.
 */
export const toolHints = (annotations: ToolAnnotations): ToolHints => {
  const readOnly = annotations.readOnlyHint === true;
  return {
    readOnly,
    destructive: annotations.destructiveHint === true || (!readOnly && annotations.destructiveHint !== false),
    openWorld: annotations.openWorldHint !== false,
  };
};

const isCount = (n: number): boolean => Number.isInteger(n) && n >= 0;

const BUILTIN_IDS: readonly string[] = TURN_TOOLS;

/** A built-in call: an unknown id is invalid; `remember_fact` is denied once anything taints the step. */
const decideBuiltin = (input: BuiltinCall): ToolCallDecision => {
  if (!BUILTIN_IDS.includes(input.tool)) return deny('invalid');
  if (input.tool === 'remember_fact' && input.taint.length > 0) return deny('tainted-memory');
  return RUN;
};

const isInvalid = (input: McpCall): boolean =>
  !Number.isFinite(input.now) ||
  !isCount(input.callsThisTurn) ||
  !MODES.includes(input.mode) ||
  input.serverId === '' ||
  // No step-0 result can exist: main's snapshot never holds the current step's siblings.
  (input.firstStep && input.taint.some((t) => t.kind === 'mcp-result'));

/** Calls with `t > now − 1 min`, no upper bound; a non-finite time counts too (fail closed). */
const callsInLastMinute = (times: readonly number[], now: number): number =>
  times.filter((t) => !Number.isFinite(t) || t > now - MINUTE_MS).length;

/**
 * Does this source taint an `auto` call to `serverId`? Only the server's own results (this turn's or history's)
 * spare its closed-world tools; an open-world tool could carry them out. An unknown kind taints.
 */
const taints = (t: TaintSource, serverId: string, openWorld: boolean): boolean => {
  switch (t.kind) {
    case 'mcp-result':
    case 'history':
      return openWorld || t.serverId !== serverId;
    case 'external':
    default:
      return true;
  }
};

/**
 * Decide one tool call: run it, ask the user (per-call confirmation) or deny it (returned to the model as denied).
 * Built-in: invalid id → `remember_fact` in a tainted step → run. MCP order: invalid → off → turn cap → server rate (caps deny before asking) → `ask` mode → destructive → not read-only
 * → tainted.
 */
export const decideToolCall = (input: ToolCallInput): ToolCallDecision => {
  if (input.source === 'builtin') return decideBuiltin(input);

  if (isInvalid(input)) return deny('invalid');
  if (input.mode === 'off') return deny('tool-off');
  // Caps before confirmation: the user is never asked for a call that could not run.
  if (input.callsThisTurn >= MCP_LIMITS.callsPerTurn) return deny('turn-cap');
  if (callsInLastMinute(input.serverCallTimes, input.now) >= MCP_LIMITS.callsPerServerPerMin) {
    return deny('server-rate');
  }
  if (input.mode === 'ask') return ask('mode-ask');

  // `auto`: only a non-destructive tool the server claims read-only, in a step no foreign text has tainted.
  const hints = toolHints(input.annotations);
  if (hints.destructive) return ask('destructive');
  if (!hints.readOnly) return ask('not-read-only');
  if (input.taint.some((t) => taints(t, input.serverId, hints.openWorld))) return ask('tainted');
  return RUN;
};
