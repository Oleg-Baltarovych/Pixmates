// Built-in AI tools in main (SPEC §6.4 M2 rows, plan M2-13, ADR 013 §3/§5 as amended by D-43, ADR 016). The worker
// only proxies a model's tool call (`tool-call` on the port); main decides and runs it here, and answers with
// `tool-result`. Main trusts nothing the worker says beyond the port's shape: for each call it checks
//   1. the turn: the id of the turn main began (another id → ignored, nothing is answered);
//   2. a call id not seen this turn (a repeat → ignored, never run twice);
//   3. `step < maxSteps`, and steps never go back (a late call for an earlier step → denied);
//   4. the tool was offered this turn (`turn.tools`; an un-offered tool → denied);
//   5. the args, parsed again with the tool's own strict schema (`shared/tools.ts`);
//   6. core `decideToolCall({source: 'builtin', tool, taint})` on main's OWN step-start snapshot: the turn's taint plus
//      `taintAfterStep` over the tools admitted in earlier steps (never the current step's siblings, never the worker's
//      view) — so `remember_fact` is denied once an untrusted result came back (`tainted-memory`).
// A denial answers one generic result (the model is told not to retry, M2-15). Tools are read-only, except
// `remember_fact`, an in-app action that writes one memory fact (source `model`, the turn's conversation) and answers a
// fixed confirmation that never echoes the fact; the user can undo it. Every system result goes back whole as JSON
// inside `dataBlock('tool-result', …)` (names, the OS and CPU strings are untrusted text; capped at `TOOL_RESULT_MAX`).
// `get_top_processes` has a cooldown (`TOP_PROCESSES_COOLDOWN_MS`) after a finished scan. The host owns the system
// reader's lifetime (`dispose` at quit); the reader stays lazy (nothing native loads before the first call). Nothing
// here reads or writes settings or secrets.
import { BUILTIN_TOOL_RESULT, TOP_PROCESSES_COOLDOWN_MS, type BuiltinToolId } from '../../content/ai.ts';
import { taintAfterStep } from '../../core/ai/turn.ts';
import { decideToolCall, type TaintSource } from '../../core/tools/policy.ts';
import type { MainToWorker, WorkerToMain } from '../../shared/ai-worker.ts';
import {
  BUILTIN_TOOL_ARGS,
  BUILTIN_TOOL_DESCRIPTIONS,
  type BuiltinToolArgs,
  type BuiltinToolCall,
} from '../../shared/tools.ts';
import { dataBlock } from '../ai/untrusted.ts';
import type { SystemRead, SystemReader } from '../sensors/system.ts';
import type { Db } from '../storage/db.ts';

/** One registry entry (ADR 013 §5: `source` tells built-ins from M-MCP tools). */
export interface BuiltinToolSpec<T extends BuiltinToolId = BuiltinToolId> {
  readonly id: T;
  readonly source: 'builtin';
  /** `read-only` reads system state; `in-app` acts inside the app only (CLAUDE.md tool rule). */
  readonly kind: 'read-only' | 'in-app';
  /** Model-facing (`shared/tools.ts`). */
  readonly description: string;
  /** Whether the result puts outside text into the prompt (`BUILTIN_TOOL_RESULT`, D-43). */
  readonly result: 'trusted' | 'untrusted';
}

const spec = <T extends BuiltinToolId>(id: T, kind: BuiltinToolSpec['kind']): BuiltinToolSpec<T> => ({
  id,
  source: 'builtin',
  kind,
  description: BUILTIN_TOOL_DESCRIPTIONS[id],
  result: BUILTIN_TOOL_RESULT[id],
});

/** The built-in tool registry of M2. */
export const BUILTIN_TOOL_REGISTRY: { readonly [T in BuiltinToolId]: BuiltinToolSpec<T> } = {
  get_system_summary: spec('get_system_summary', 'read-only'),
  get_top_processes: spec('get_top_processes', 'read-only'),
  get_disk_usage: spec('get_disk_usage', 'read-only'),
  get_network_status: spec('get_network_status', 'read-only'),
  remember_fact: spec('remember_fact', 'in-app'),
};

export type ToolCallMessage = Extract<WorkerToMain, { type: 'tool-call' }>;
export type ToolResultMessage = Extract<MainToWorker, { type: 'tool-result' }>;

/** What main sent the worker for this turn (the chat controller passes the same values, M2-18). */
export interface TurnTools {
  readonly id: string;
  /** The tools offered at step 0 (`planTurn` `tools`). */
  readonly tools: readonly BuiltinToolId[];
  /** The turn's start taint (`planTurn` `taint`). */
  readonly taint: readonly TaintSource[];
  readonly maxSteps: number;
  /** Where a `remember_fact` fact came from; null without a stored conversation. */
  readonly conversationId: number | null;
}

/** What the trace line in the chat shows (M2-21); `factId` carries the undo. */
export type ToolTraceStatus = 'ok' | 'denied' | 'unavailable' | 'cooldown' | 'full' | 'not-stored';
export interface ToolTrace {
  readonly tool: BuiltinToolId;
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
  /** Monotonic ms (`performance.now()`): the cooldown clock. */
  readonly monotonicNow: () => number;
  /** Wall-clock ms (`Date.now()`): a fact's `created_at`. */
  readonly wallNow: () => number;
  /** One line per programming error, without arguments or results. */
  readonly log: (line: string) => void;
}

export interface ToolHost {
  /** The turn whose calls are answered from now on (replaces any earlier one). */
  beginTurn(turn: TurnTools): void;
  /** No more calls of this turn are answered (a no-op for another id). */
  endTurn(id: string): void;
  handle(message: ToolCallMessage): Promise<ToolHandled>;
  /** Removes a fact `remember_fact` saved in this session; false for any other id or a second undo. */
  undoFact(factId: number): boolean;
  /** At quit: the system reader cancels a pending sample. */
  dispose(): void;
}

/** Fixed, model-facing texts: no data, so nothing in them is untrusted. */
const TEXT = {
  denied: 'denied: this tool call is not allowed now; do not retry it',
  unavailable: 'unavailable: the system data could not be read; say so, do not guess numbers',
  cooldown: 'refused: called again too soon; use the earlier result',
  saved: 'saved: the fact is in memory; the user can see and undo it',
  full: 'not saved: memory is full; the user can delete facts in settings',
  notStored: 'not saved: memory could not be written',
} as const;

type RunResult = {
  readonly ok: boolean;
  readonly text: string;
  readonly status: ToolTraceStatus;
  readonly factId?: number;
};

/** A system read → the whole value as JSON in a tool-result data block, or the fixed unavailable text. */
const systemResult = <T>(read: SystemRead<T>): RunResult =>
  read.ok
    ? { ok: true, text: dataBlock('tool-result', JSON.stringify(read.value)), status: 'ok' }
    : { ok: false, text: TEXT.unavailable, status: 'unavailable' };

interface TurnState {
  readonly turn: TurnTools;
  readonly seen: Set<string>;
  /** Tools admitted (run) per step: the source of main's step-start snapshot. */
  readonly admitted: Map<number, BuiltinToolId[]>;
  lastStep: number;
}

export function createToolHost(deps: ToolHostDeps): ToolHost {
  let current: TurnState | undefined;
  const savedFacts = new Set<number>();
  const top = { running: 0, finishedAt: Number.NEGATIVE_INFINITY };

  /** The taint at the start of `step`: the turn's own plus the results of every earlier (completed) step. */
  const snapshot = (state: TurnState, step: number): TaintSource[] => {
    const earlier = [...state.admitted].filter(([s]) => s < step).flatMap(([, tools]) => tools);
    return taintAfterStep(state.turn.taint, earlier);
  };

  const runTopProcesses = async (args: BuiltinToolArgs<'get_top_processes'>): Promise<RunResult> => {
    // A sibling joining a running scan shares its sample (the reader coalesces); only a fresh scan waits out the cooldown.
    if (top.running === 0 && deps.monotonicNow() - top.finishedAt < TOP_PROCESSES_COOLDOWN_MS) {
      return { ok: false, text: TEXT.cooldown, status: 'cooldown' };
    }
    top.running += 1;
    try {
      return systemResult(await deps.reader.topProcesses(args.by, args.limit));
    } finally {
      top.running -= 1;
      top.finishedAt = deps.monotonicNow();
    }
  };

  const rememberFact = (args: BuiltinToolArgs<'remember_fact'>, turn: TurnTools): RunResult => {
    const saved = deps.memory.addMemoryFact({
      text: args.text,
      source: 'model',
      conversationId: turn.conversationId,
      createdAt: deps.wallNow(),
    });
    if (saved.ok) {
      savedFacts.add(saved.id);
      return { ok: true, text: TEXT.saved, status: 'ok', factId: saved.id };
    }
    return saved.code === 'full'
      ? { ok: false, text: TEXT.full, status: 'full' }
      : { ok: false, text: TEXT.notStored, status: 'not-stored' };
  };

  const run = async (call: BuiltinToolCall, turn: TurnTools): Promise<RunResult> => {
    switch (call.name) {
      case 'get_system_summary':
        return systemResult(await deps.reader.summary());
      case 'get_top_processes':
        return runTopProcesses(call.args);
      case 'get_disk_usage':
        return systemResult(deps.reader.diskUsage());
      case 'get_network_status':
        return systemResult(deps.reader.networkStatus());
      case 'remember_fact':
        return rememberFact(call.args, turn);
    }
  };

  /** The call with its args parsed by the tool's own schema, or undefined. */
  const parseCall = (message: ToolCallMessage): BuiltinToolCall | undefined => {
    const parsed = BUILTIN_TOOL_ARGS[message.name].safeParse(message.args);
    // The schema of `message.name` produced these args, so the pair is one `BuiltinToolCall` variant.
    return parsed.success ? ({ name: message.name, args: parsed.data } as BuiltinToolCall) : undefined;
  };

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
      current = { turn, seen: new Set(), admitted: new Map(), lastStep: 0 };
    },
    endTurn(id) {
      if (current?.turn.id === id) current = undefined;
    },
    async handle(message) {
      const state = current;
      if (state === undefined || state.turn.id !== message.id) return { kind: 'ignored', why: 'stale-turn' };
      if (state.seen.has(message.callId)) return { kind: 'ignored', why: 'repeated-call' };
      state.seen.add(message.callId);

      const { turn } = state;
      if (message.step >= turn.maxSteps || message.step < state.lastStep || !turn.tools.includes(message.name)) {
        return deny(message);
      }
      state.lastStep = message.step;
      const call = parseCall(message);
      if (call === undefined) return deny(message);
      const decision = decideToolCall({ source: 'builtin', tool: call.name, taint: snapshot(state, message.step) });
      if (decision.kind !== 'run') {
        if (decision.kind === 'deny' && decision.reason === 'invalid') deps.log(`[tools] invalid built-in call`);
        return deny(message);
      }
      const admitted = state.admitted.get(message.step) ?? [];
      admitted.push(call.name);
      state.admitted.set(message.step, admitted);

      const result = await run(call, turn);
      // The turn ended (or a new one began) while the tool ran: its result goes nowhere.
      if (current !== state) return { kind: 'ignored', why: 'stale-turn' };
      return answer(message, result);
    },
    undoFact(factId) {
      if (!savedFacts.delete(factId)) return false;
      return deps.memory.deleteMemoryFact(factId);
    },
    dispose() {
      current = undefined;
      deps.reader.dispose();
    },
  };
}
