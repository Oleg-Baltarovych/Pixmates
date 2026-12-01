// Tool-call policy (ADR 013 §3, §5; plan M2 Design → Core, D-35). Pure: the AI SDK `toolApproval` function in main
// only calls this; time enters as `now`, the limits come from `content/ai.ts`. Built-in tools are read-only or in-app
// actions and run; a call to a user-connected MCP tool is untrusted, and nothing is auto-approved by default.
import { MCP_LIMITS } from '../../content/ai.ts';

/** Per-tool mode the user sets (ADR 013 §3). A newly discovered tool is `off`; enabling it sets `ask`. */
export type ToolMode = 'off' | 'ask' | 'auto';

/**
 * Untrusted text that entered the current turn.
 * - `external`: clipboard, a window title, a hook payload, a built-in result carrying names — present before or
 *   outside any MCP call, so it is foreign to every server;
 * - `mcp-result`: a result of an MCP call, foreign to every server but its own.
 */
export type TaintSource = { readonly kind: 'external' } | { readonly kind: 'mcp-result'; readonly serverId: string };

interface CallCommon {
  readonly taint: readonly TaintSource[];
  /** The call belongs to the turn's first step (its calls may run in parallel). */
  readonly firstStep: boolean;
  readonly now: number;
}

export interface BuiltinCall extends CallCommon {
  readonly source: 'builtin';
}

export interface McpCall extends CallCommon {
  readonly source: 'mcp';
  readonly serverId: string;
  readonly mode: ToolMode;
  /** The server's `readOnlyHint` (its own claim, ADR 013 §3). */
  readonly readOnly: boolean;
  /** The server's `destructiveHint`. */
  readonly destructive: boolean;
  /** MCP calls already made in this turn, across all servers. */
  readonly callsThisTurn: number;
  /** Start times of this server's earlier calls (main keeps at least the last minute). */
  readonly serverCallTimes: readonly number[];
}

export type ToolCallInput = BuiltinCall | McpCall;

export type AskReason = 'mode-ask' | 'not-read-only' | 'destructive' | 'tainted';
export type DenyReason = 'tool-off' | 'turn-cap' | 'server-rate' | 'invalid';

export type ToolCallDecision =
  | { readonly kind: 'run' }
  | { readonly kind: 'ask'; readonly reason: AskReason }
  | { readonly kind: 'deny'; readonly reason: DenyReason };

/** The rate window of `MCP_LIMITS.callsPerServerPerMin` (a unit conversion). */
const MINUTE_MS = 60_000;

const RUN: ToolCallDecision = { kind: 'run' };
const ask = (reason: AskReason): ToolCallDecision => ({ kind: 'ask', reason });
const deny = (reason: DenyReason): ToolCallDecision => ({ kind: 'deny', reason });

const isCount = (n: number): boolean => Number.isInteger(n) && n >= 0;

/** Calls to the server in `(now − 1 min, now]`; a timestamp after `now` is not a call in the window. */
const callsInLastMinute = (times: readonly number[], now: number): number =>
  times.filter((t) => t > now - MINUTE_MS && t <= now).length;

/**
 * Untrusted text from somewhere other than `serverId` reached this call. In the first step only text that came in
 * with the turn counts: results of the step's parallel siblings do not (ADR 013 §3).
 */
const taintedFor = (serverId: string, taint: readonly TaintSource[], firstStep: boolean): boolean =>
  taint.some((t) => (t.kind === 'external' ? true : !firstStep && t.serverId !== serverId));

/** Decide one tool call: run it, ask the user (per-call confirmation) or deny it (returned to the model as denied). */
export const decideToolCall = (input: ToolCallInput): ToolCallDecision => {
  if (input.source === 'builtin') return RUN;

  if (!Number.isFinite(input.now) || !isCount(input.callsThisTurn)) return deny('invalid');
  if (input.mode === 'off') return deny('tool-off');
  // Caps before confirmation: the user is never asked for a call that could not run.
  if (input.callsThisTurn >= MCP_LIMITS.callsPerTurn) return deny('turn-cap');
  if (callsInLastMinute(input.serverCallTimes, input.now) >= MCP_LIMITS.callsPerServerPerMin) {
    return deny('server-rate');
  }
  if (input.mode === 'ask') return ask('mode-ask');

  // `auto`: only a tool the server claims read-only and not destructive, in a turn no foreign text has tainted.
  if (input.destructive) return ask('destructive');
  if (!input.readOnly) return ask('not-read-only');
  if (taintedFor(input.serverId, input.taint, input.firstStep)) return ask('tainted');
  return RUN;
};
