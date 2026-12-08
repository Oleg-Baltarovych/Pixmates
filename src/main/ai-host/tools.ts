// Built-in AI tools in main (SPEC §6.4 M2 + M4 rows, plan M2-13 / M4-15, ADR 013 §3/§5 as amended by D-43, ADR 016,
// ADR 019 §4). The worker
// only proxies a model's tool call (`tool-call` on the port); main decides and runs it here, and answers with
// `tool-result`. Main trusts nothing the worker says beyond the port's shape: for each call it checks
//   1. the turn: the id of the turn main began (another id → ignored, nothing is answered);
//   2. a call id not seen this turn (a repeat → ignored, never run twice);
//   3. `step < maxSteps`, steps never go back, and a step the worker already reported done (`usage{step}` →
//      `stepFinished`) takes no more calls;
//   4. the tool was offered this turn (`turn.tools`; an un-offered tool → denied);
//   5. the args, parsed again with the tool's own strict schema (`shared/tools.ts`);
//   6. core `decideToolCall({source: 'builtin', tool, taint})` on main's OWN snapshot: the turn's start taint plus
//      `taintAfterStep` over EVERY tool whose result main has already answered in this turn, whatever step the worker
//      put on it (only still-pending siblings are left out: their results have not reached the model). The taint never
//      comes from the worker, and its step labels never clean it — so `remember_fact` is denied once an untrusted
//      result came back (`tainted-memory`);
//   7. the per-turn caps (`BUILTIN_TOOL_TURN_CAPS`: built-in calls, `remember_fact` and `draft_handoff` calls).
// The dev tools (M4-15) go through the same checks (they are offered only while their feature is on, `planTurn`):
// - `get_ci_failure` (read-only): the CI watcher's held failure (`GitCi.failure()`) as one `ci-log` data block
//   (`ai/ci-log.ts`: names first, then the log tail, never cut at its end); none held → the fixed unavailable text.
//   Untrusted: it taints the rest of the turn.
// - `get_dev_status` (read-only): `companion/dev-status.ts` as JSON in a `dev-status` data block (no paths, no
//   session ids); untrusted (a branch name), it taints too.
// - `draft_handoff` (in-app action): a draft card in the chat (`companion/handoffs.ts`, memory only), `tainted` = the
//   same snapshot `decideToolCall` reads (history taint included); a secret-like text is refused; the model gets a
//   fixed text that never echoes the draft. A draft made by a turn that ended meanwhile is cancelled again.
// A denial answers one generic result (the model is told not to retry). `endTurn` returns the turn's FINAL taint (the
// same rule over every answered result), which the chat stores on the turn's messages (M2-18). Tools are read-only,
// except `remember_fact`, an in-app action that writes one memory fact (source `model`, the turn's conversation; a
// secret-like text, a duplicate or a full memory is refused with a fixed text) and answers a fixed confirmation that
// never echoes the fact; the user can undo it (only while the row is still that unedited model fact). A fact written
// by a turn that ended meanwhile is deleted again (no fact without its trace and undo). Every system result goes back
// as valid JSON inside `dataBlock('tool-result', …)` (names and the OS / CPU strings are untrusted text): strings are
// NFKC-folded before `JSON.stringify` (so the block's own NFKC cannot fold a fullwidth quote into a raw `"`), and
// whole trailing process rows are dropped (`rowsOmitted`) until the block fits `TOOL_RESULT_MAX` unmarked.
// `get_top_processes` scans each order (cpu, ram) at most once per turn; a repeat gets the same result. The host owns
// the system reader's lifetime (`dispose` at quit); the reader stays lazy (nothing native loads before the first
// call). Nothing here reads or writes settings or secrets.
import { BUILTIN_TOOL_RESULT, type TurnToolId } from '../../content/ai.ts';
import { overTurnCap, taintAfterStep } from '../../core/ai/turn.ts';
import { decideToolCall, type TaintSource } from '../../core/tools/policy.ts';
import type { MainToWorker, WorkerToMain } from '../../shared/ai-worker.ts';
import {
  TOOL_DENIED_TEXT,
  TURN_TOOL_ARGS,
  TURN_TOOL_DESCRIPTIONS,
  type TurnToolArgs,
  type TurnToolCall,
  type ToolTraceStatus,
} from '../../shared/tools.ts';
import { ciLogBlock, type CiFailureText } from '../ai/ci-log.ts';
import { dataBlock, type DataKind } from '../ai/untrusted.ts';
import type { DevStatus } from '../companion/dev-status.ts';
import type { HandoffDrafts } from '../companion/handoffs.ts';
import type { SystemRead, SystemReader, TopBy, TopProcesses } from '../sensors/system.ts';
import type { Db } from '../storage/db.ts';
import { looksLikeSecret } from './secret-like.ts';

/** One registry entry (ADR 013 §5: `source` tells built-ins from M-MCP tools). */
export interface BuiltinToolSpec<T extends TurnToolId = TurnToolId> {
  readonly id: T;
  readonly source: 'builtin';
  /** `read-only` reads system state; `in-app` acts inside the app only (CLAUDE.md tool rule). */
  readonly kind: 'read-only' | 'in-app';
  /** Model-facing (`shared/tools.ts`). */
  readonly description: string;
  /** Whether the result puts outside text into the prompt (`BUILTIN_TOOL_RESULT`, D-43). */
  readonly result: 'trusted' | 'untrusted';
}

const spec = <T extends TurnToolId>(id: T, kind: BuiltinToolSpec['kind']): BuiltinToolSpec<T> => ({
  id,
  source: 'builtin',
  kind,
  description: TURN_TOOL_DESCRIPTIONS[id],
  result: BUILTIN_TOOL_RESULT[id],
});

/** The built-in tool registry: the M2 tools and the M4 dev tools (`TURN_TOOLS`). */
export const BUILTIN_TOOL_REGISTRY: { readonly [T in TurnToolId]: BuiltinToolSpec<T> } = {
  get_system_summary: spec('get_system_summary', 'read-only'),
  get_top_processes: spec('get_top_processes', 'read-only'),
  get_disk_usage: spec('get_disk_usage', 'read-only'),
  get_network_status: spec('get_network_status', 'read-only'),
  remember_fact: spec('remember_fact', 'in-app'),
  get_dev_status: spec('get_dev_status', 'read-only'),
  get_ci_failure: spec('get_ci_failure', 'read-only'),
  draft_handoff: spec('draft_handoff', 'in-app'),
};

export type ToolCallMessage = Extract<WorkerToMain, { type: 'tool-call' }>;
export type ToolResultMessage = Extract<MainToWorker, { type: 'tool-result' }>;

/** What main sent the worker for this turn (the chat controller passes the same values, M2-18). */
export interface TurnTools {
  readonly id: string;
  /** The tools offered at step 0 (`planTurn` `tools`). */
  readonly tools: readonly TurnToolId[];
  /** The turn's start taint (`planTurn` `taint`). */
  readonly taint: readonly TaintSource[];
  readonly maxSteps: number;
  /** Where a `remember_fact` fact or a `draft_handoff` draft came from; null without a stored conversation. */
  readonly conversationId: number | null;
}

/** What the trace line in the chat shows (M2-21); `factId` carries the undo. Statuses: `shared/tools.ts`. */
export interface ToolTrace {
  readonly tool: TurnToolId;
  readonly status: ToolTraceStatus;
  readonly factId?: number;
}

export type ToolHandled =
  | { readonly kind: 'answered'; readonly reply: ToolResultMessage; readonly trace: ToolTrace }
  /** Not answered: a call of another (or no) turn, a repeated call id, or a result that landed after its turn ended. */
  | { readonly kind: 'ignored'; readonly why: 'stale-turn' | 'repeated-call' };

export interface ToolHostDeps {
  readonly reader: SystemReader;
  readonly memory: Pick<Db, 'addMemoryFact' | 'deleteMemoryFact'>;
  /** Wall-clock ms (`Date.now()`): a fact's `created_at`. */
  readonly wallNow: () => number;
  /** One line per programming error, without arguments or results. */
  readonly log: (line: string) => void;
  readonly dev: DevToolDeps;
}

/** What the dev tools read and write (M4-15); each tool is offered only while its feature is on (`planTurn`). */
export interface DevToolDeps {
  /** The CI watcher's held failure once read (`GitCi.failure()`), or null. */
  readonly ciFailure: () => Promise<CiFailureText | null>;
  /** `companion/dev-status.ts`. */
  readonly status: () => Promise<DevStatus>;
  readonly drafts: Pick<HandoffDrafts, 'create' | 'cancel'>;
}

export interface ToolHost {
  /** The turn whose calls are answered from now on (replaces any earlier one). */
  beginTurn(turn: TurnTools): void;
  /**
   * No more calls of this turn are answered. Returns the turn's final taint: the start taint plus `taintAfterStep`
   * over every result answered in it (M2-18 stores it on the turn's user and assistant messages); undefined for
   * another id.
   */
  endTurn(id: string): TaintSource[] | undefined;
  /** The worker reported `usage{step}` for this turn: calls labelled with that step or an earlier one are denied. */
  stepFinished(id: string, step: number): void;
  handle(message: ToolCallMessage): Promise<ToolHandled>;
  /** Removes a fact `remember_fact` saved in this session; false for any other id or a second undo. */
  undoFact(factId: number): boolean;
  /** At quit: the system reader cancels a pending sample. */
  dispose(): void;
}

/** Fixed, model-facing texts: no data, so nothing in them is untrusted. */
const TEXT = {
  denied: TOOL_DENIED_TEXT,
  unavailable: 'unavailable: the system data could not be read; say so, do not guess numbers',
  saved: 'saved: the fact is in memory; the user can see and undo it',
  duplicate: 'already saved: this fact is in memory already',
  secret: 'not saved: looks like a secret',
  full: 'not saved: memory is full; the user can delete facts in settings',
  notStored: 'not saved: memory could not be written',
  noCiFailure: 'unavailable: no red CI run is known now; say so, do not guess a cause',
  drafted:
    'drafted: the user sees the task as a card in this chat, can edit it and decides whether to hand it to Claude ' +
    'Code; do not repeat its text',
  draftSecret: 'not drafted: the task looks like it holds a secret; ask the user to describe it without one',
  draftOff: 'not drafted: handing tasks to Claude Code is off; the user can turn it on in settings',
  draftInvalid: 'not drafted: the title or the body is empty or too long',
} as const;

type RunResult = {
  readonly ok: boolean;
  readonly text: string;
  readonly status: ToolTraceStatus;
  readonly factId?: number;
  /** A draft `draft_handoff` made (cancelled again when its turn ended meanwhile). */
  readonly draftId?: string;
};

const UNAVAILABLE: RunResult = { ok: false, text: TEXT.unavailable, status: 'unavailable' };

/** Every string NFKC-folded (what `dataBlock` will read), so `JSON.stringify` escapes what folds into `"` or `\`. */
const folded = (value: unknown): unknown => {
  if (typeof value === 'string') return value.normalize('NFKC');
  if (Array.isArray(value)) return value.map(folded);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, folded(v)]));
  }
  return value;
};
const blockOf = (value: unknown, kind: DataKind = 'tool-result'): string =>
  dataBlock(kind, JSON.stringify(folded(value)));
/** A block `dataBlock` did not cut (its open tag has no `truncated` mark), so the JSON inside is whole. */
const whole = (block: string, kind: DataKind = 'tool-result'): boolean => block.startsWith(`<data kind="${kind}">\n`);

/** A system read → the whole value as JSON in a tool-result data block, or the fixed unavailable text. */
const systemResult = <T>(read: SystemRead<T>): RunResult =>
  read.ok ? { ok: true, text: blockOf(read.value), status: 'ok' } : UNAVAILABLE;

/**
 * A process list as JSON that fits the block uncut: whole trailing rows dropped (`rowsOmitted`) until it does,
 * measured on the block itself (after NFKC and escaping). The reader's `truncated` is `scanTruncated` here.
 */
const topResult = (read: SystemRead<TopProcesses>): RunResult => {
  if (!read.ok) return UNAVAILABLE;
  const { by, rows, seen, skipped, truncated } = read.value;
  const shaped = (kept: number) => ({
    by,
    rows: rows.slice(0, kept),
    seen,
    skipped,
    scanTruncated: truncated,
    ...(kept < rows.length ? { rowsOmitted: rows.length - kept } : {}),
  });
  for (let kept = rows.length; kept > 0; kept -= 1) {
    const block = blockOf(shaped(kept));
    if (whole(block)) return { ok: true, text: block, status: 'ok' };
  }
  return { ok: true, text: blockOf(shaped(0)), status: 'ok' };
};

interface Admitted {
  readonly tool: TurnToolId;
  /** Main has its result: from now on it is in the turn's taint snapshot. */
  answered: boolean;
}

interface TurnState {
  readonly turn: TurnTools;
  readonly seen: Set<string>;
  /** Every call admitted (run) this turn, in order: the source of the taint snapshot and the call cap. */
  readonly admitted: Admitted[];
  /** Each order's result this turn (a repeat gets it, no new scan). */
  readonly top: Map<TopBy, Promise<RunResult>>;
  lastStep: number;
  /** The highest step the worker reported done (`usage`); -1 before any. */
  doneStep: number;
}

export function createToolHost(deps: ToolHostDeps): ToolHost {
  let current: TurnState | undefined;
  /** Facts `remember_fact` saved this session → their `created_at` (the undo guard). */
  const savedFacts = new Map<number, number>();

  /** The taint now: the turn's own plus every result main has answered (pending siblings excluded). */
  const snapshot = (state: TurnState): TaintSource[] =>
    taintAfterStep(
      state.turn.taint,
      state.admitted.filter((a) => a.answered).map((a) => a.tool),
    );

  const removeFact = (factId: number): boolean => {
    const createdAt = savedFacts.get(factId);
    if (createdAt === undefined) return false;
    savedFacts.delete(factId);
    return deps.memory.deleteMemoryFact(factId, { source: 'model', createdAt });
  };

  const runTopProcesses = (args: TurnToolArgs<'get_top_processes'>, state: TurnState): Promise<RunResult> => {
    const cached = state.top.get(args.by);
    if (cached !== undefined) return cached;
    // Parallel cpu + ram siblings share one sample (the reader coalesces); each order runs once per turn.
    const result = deps.reader.topProcesses(args.by, args.limit).then(topResult);
    state.top.set(args.by, result);
    return result;
  };

  const rememberFact = (args: TurnToolArgs<'remember_fact'>, turn: TurnTools): RunResult => {
    if (looksLikeSecret(args.text)) return { ok: false, text: TEXT.secret, status: 'secret' };
    const createdAt = deps.wallNow();
    let saved;
    try {
      saved = deps.memory.addMemoryFact({
        text: args.text,
        source: 'model',
        conversationId: turn.conversationId,
        createdAt,
      });
    } catch (error) {
      // The error text may quote the fact; its name is enough.
      deps.log(`[tools] remember_fact not stored (${error instanceof Error ? error.name : 'unknown'})`);
      return { ok: false, text: TEXT.notStored, status: 'not-stored' };
    }
    if (saved.ok) {
      savedFacts.set(saved.id, createdAt);
      return { ok: true, text: TEXT.saved, status: 'ok', factId: saved.id };
    }
    switch (saved.code) {
      case 'duplicate':
        return { ok: false, text: TEXT.duplicate, status: 'duplicate' };
      case 'full':
        return { ok: false, text: TEXT.full, status: 'full' };
      default:
        return { ok: false, text: TEXT.notStored, status: 'not-stored' };
    }
  };

  const ciFailure = async (): Promise<RunResult> => {
    const failure = await deps.dev.ciFailure();
    return failure === null
      ? { ok: false, text: TEXT.noCiFailure, status: 'unavailable' }
      : { ok: true, text: ciLogBlock(failure), status: 'ok' };
  };

  /** The status as JSON in a `dev-status` block (≪ its cap; an oversize one is refused, never sent cut). */
  const devStatus = async (): Promise<RunResult> => {
    const block = blockOf(await deps.dev.status(), 'dev-status');
    if (whole(block, 'dev-status')) return { ok: true, text: block, status: 'ok' };
    deps.log('[tools] dev status over its block cap');
    return UNAVAILABLE;
  };

  const draftHandoff = (args: TurnToolArgs<'draft_handoff'>, state: TurnState): RunResult => {
    const made = deps.dev.drafts.create({
      conversationId: state.turn.conversationId,
      title: args.title,
      body: args.body,
      // The same snapshot `decideToolCall` read for this call (the history taint is in the turn's start taint).
      tainted: snapshot(state).length > 0,
    });
    if (made.ok) return { ok: true, text: TEXT.drafted, status: 'ok', draftId: made.draftId };
    switch (made.code) {
      case 'secret':
        return { ok: false, text: TEXT.draftSecret, status: 'secret' };
      case 'disabled':
        return { ok: false, text: TEXT.draftOff, status: 'unavailable' };
      case 'invalid':
        return { ok: false, text: TEXT.draftInvalid, status: 'denied' };
    }
  };

  const run = async (call: TurnToolCall, state: TurnState): Promise<RunResult> => {
    switch (call.name) {
      case 'get_system_summary':
        return systemResult(await deps.reader.summary());
      case 'get_top_processes':
        return runTopProcesses(call.args, state);
      case 'get_disk_usage':
        return systemResult(deps.reader.diskUsage());
      case 'get_network_status':
        return systemResult(deps.reader.networkStatus());
      case 'remember_fact':
        return rememberFact(call.args, state.turn);
      case 'get_ci_failure':
        return ciFailure();
      case 'get_dev_status':
        return devStatus();
      case 'draft_handoff':
        return draftHandoff(call.args, state);
    }
  };

  /** The call with its args parsed by the tool's own schema, or undefined. */
  const parseCall = (message: ToolCallMessage): TurnToolCall | undefined => {
    const parsed = TURN_TOOL_ARGS[message.name].safeParse(message.args);
    // The schema of `message.name` produced these args, so the pair is one `TurnToolCall` variant.
    return parsed.success ? ({ name: message.name, args: parsed.data } as TurnToolCall) : undefined;
  };

  /** Over a per-turn cap (`BUILTIN_TOOL_TURN_CAPS`, core `overTurnCap`)? */
  const overCap = (state: TurnState, tool: TurnToolId): boolean =>
    overTurnCap(
      state.admitted.map((a) => a.tool),
      tool,
    );

  const answer = (message: ToolCallMessage, result: RunResult): ToolHandled => ({
    kind: 'answered',
    reply: { type: 'tool-result', id: message.id, callId: message.callId, ok: result.ok, text: result.text },
    trace:
      result.factId === undefined
        ? { tool: message.name, status: result.status }
        : { tool: message.name, status: result.status, factId: result.factId },
  });
  const deny = (message: ToolCallMessage): ToolHandled =>
    answer(message, { ok: false, text: TEXT.denied, status: 'denied' });

  return {
    beginTurn(turn) {
      current = {
        turn,
        seen: new Set(),
        admitted: [],
        top: new Map(),
        lastStep: 0,
        doneStep: -1,
      };
    },
    endTurn(id) {
      if (current?.turn.id !== id) return undefined;
      const final = snapshot(current);
      current = undefined;
      return final;
    },
    stepFinished(id, step) {
      if (current?.turn.id === id) current.doneStep = Math.max(current.doneStep, step);
    },
    async handle(message) {
      const state = current;
      if (state === undefined || state.turn.id !== message.id) return { kind: 'ignored', why: 'stale-turn' };
      if (state.seen.has(message.callId)) return { kind: 'ignored', why: 'repeated-call' };
      state.seen.add(message.callId);
      const { turn } = state;
      if (
        message.step >= turn.maxSteps ||
        message.step < state.lastStep ||
        message.step <= state.doneStep ||
        !turn.tools.includes(message.name)
      ) {
        return deny(message);
      }
      state.lastStep = message.step;
      const call = parseCall(message);
      if (call === undefined) return deny(message);
      const decision = decideToolCall({ source: 'builtin', tool: call.name, taint: snapshot(state) });
      if (decision.kind !== 'run') {
        if (decision.kind === 'deny' && decision.reason === 'invalid') deps.log(`[tools] invalid built-in call`);
        return deny(message);
      }
      if (overCap(state, call.name)) return deny(message);
      const admitted: Admitted = { tool: call.name, answered: false };
      state.admitted.push(admitted);

      let result: RunResult;
      try {
        result = await run(call, state);
      } catch (error: unknown) {
        // A reader that rejects (a bug: they answer failures as results) still gets the call answered.
        deps.log(`[tools] ${call.name} failed (${error instanceof Error ? error.name : 'unknown'})`);
        result = UNAVAILABLE;
      }
      // The turn ended (or a new one began) while the tool ran: its result goes nowhere, and a fact or a draft it
      // made would have no trace, undo or turn in the chat, so it is removed again.
      if (current !== state) {
        if (result.factId !== undefined) removeFact(result.factId);
        if (result.draftId !== undefined) deps.dev.drafts.cancel(result.draftId);
        return { kind: 'ignored', why: 'stale-turn' };
      }
      admitted.answered = true;
      return answer(message, result);
    },
    undoFact(factId) {
      return removeFact(factId);
    },
    dispose() {
      current = undefined;
      deps.reader.dispose();
    },
  };
}
