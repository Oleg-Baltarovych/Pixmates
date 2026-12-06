// Built-in AI tools in main (SPEC §6.4 M2 rows, plan M2-13, ADR 013 §3/§5 as amended by D-43, ADR 016). The worker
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
//   7. the per-turn caps (`BUILTIN_TOOL_TURN_CAPS`: built-in calls, `remember_fact` calls).
// A dev tool (`DEV_TOOLS`: the port carries their calls since M4-07) is refused before any of 3–7 until M4-15 wires
// its runner: the generic denial, no trace line (`refused`).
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
import { BUILTIN_TOOL_RESULT, BUILTIN_TOOLS, type BuiltinToolId } from '../../content/ai.ts';
import { overTurnCap, taintAfterStep } from '../../core/ai/turn.ts';
import { decideToolCall, type TaintSource } from '../../core/tools/policy.ts';
import type { MainToWorker, WorkerToMain } from '../../shared/ai-worker.ts';
import {
  BUILTIN_TOOL_ARGS,
  BUILTIN_TOOL_DESCRIPTIONS,
  TOOL_DENIED_TEXT,
  type BuiltinToolArgs,
  type BuiltinToolCall,
  type ToolTraceStatus,
} from '../../shared/tools.ts';
import { dataBlock } from '../ai/untrusted.ts';
import type { SystemRead, SystemReader, TopBy, TopProcesses } from '../sensors/system.ts';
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
/** A call of one of the built-ins this host runs. */
type BuiltinCallMessage = Extract<ToolCallMessage, { name: BuiltinToolId }>;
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

/** What the trace line in the chat shows (M2-21); `factId` carries the undo. Statuses: `shared/tools.ts`. */
export interface ToolTrace {
  readonly tool: BuiltinToolId;
  readonly status: ToolTraceStatus;
  readonly factId?: number;
}

export type ToolHandled =
  | { readonly kind: 'answered'; readonly reply: ToolResultMessage; readonly trace: ToolTrace }
  /** A tool this host does not run yet (a dev tool until M4-15): the generic denial, without a trace line. */
  | { readonly kind: 'refused'; readonly reply: ToolResultMessage }
  /** Not answered: a call of another (or no) turn, a repeated call id, or a result that landed after its turn ended. */
  | { readonly kind: 'ignored'; readonly why: 'stale-turn' | 'repeated-call' };

export interface ToolHostDeps {
  readonly reader: SystemReader;
  readonly memory: Pick<Db, 'addMemoryFact' | 'deleteMemoryFact'>;
  /** Wall-clock ms (`Date.now()`): a fact's `created_at`. */
  readonly wallNow: () => number;
  /** One line per programming error, without arguments or results. */
  readonly log: (line: string) => void;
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
} as const;

/**
 * Text that looks like a credential: provider key prefixes (OpenAI / Anthropic `sk-`, GitHub `ghp_` /
 * `github_pat_`, AWS `AKIA`, Slack `xoxb-` / `xoxp-`), a hex run of ≥ 32, or a base64-like run of ≥ 32 with letters
 * and digits. A false positive costs one unsaved fact; a false negative stores a secret for a month of prompts.
 */
const SECRET_PATTERNS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/u,
  /\bghp_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[bp]-[A-Za-z0-9-]{6,}/u,
  /\b[0-9a-fA-F]{32,}\b/u,
] as const;
const LONG_RUN = /[A-Za-z0-9+/=_-]{32,}/gu;

/**
 * M2-29 review — a secret word (en / uk, a few inflections; whole words only, so «Ключова», «Pins» do not count)
 * followed by a value: after `:` / `=` (at most one short clause between) any token of ≥ 3; after «is» / «це» / a dash
 * a token with a digit or a quoted one; or right after the word (one word between at most) a token with a digit
 * («PIN 4321», «пін-код картки 0000»). «Password managers», «Секрет успіху — сон» stay facts.
 */
const SECRET_WORD = String.raw`(?<![\p{L}\p{N}])(?:pass(?:word|wd|code|phrase)s?|pwd|pin(?:[ -]?code)?|tokens?|secrets?|api[ _-]?keys?|парол(?:ь|я|ем|і|ів|ю)|пін(?:-?код(?:у|ом)?)?|токен(?:а|ом|и|ів|у)?|ключ(?:а|ем|і|ів|у)?|секрет(?:а|ом|и|ів|у|ний|на|не)?)(?![\p{L}\p{N}])`;
const CLAUSE = String.raw`[^.!?;,\n:=]{0,30}?`;
const DIGIT_VALUE = String.raw`["'«“]?(?=\S*\d)\S{3,}`;
const QUOTED_VALUE = String.raw`["'«“]\S{2,}`;
const KEYWORD_PATTERNS = [
  new RegExp(String.raw`${SECRET_WORD}${CLAUSE}[:=]\s*\S{3,}`, 'iu'),
  new RegExp(String.raw`${SECRET_WORD}${CLAUSE}\s(?:is|was|це|є|—|–|-)\s+(?:${DIGIT_VALUE}|${QUOTED_VALUE})`, 'iu'),
  new RegExp(String.raw`${SECRET_WORD}(?:\s+\p{L}+)?\s+${DIGIT_VALUE}`, 'iu'),
] as const;

/**
 * M2-29 review — a card- or IBAN-like digit run: digits with spaces or hyphens, at least `CARD_DIGITS_MIN` digits
 * (payment cards have 13–19). Dates, times and phone numbers (≤ 12 digits, or broken by `,` / `:`) stay below it.
 */
const DIGIT_RUN = /\d[\d -]{11,}\d/gu;
const CARD_DIGITS_MIN = 13;
const digitCount = (run: string): number => run.replace(/\D/gu, '').length;

/** Checked on the NFKC form, so full-width or other compatibility look-alikes (`ｓｋ－ａｎｔ－…`) fold to ASCII first. */
export const looksLikeSecret = (raw: string): boolean => {
  const text = raw.normalize('NFKC');
  return (
    SECRET_PATTERNS.some((pattern) => pattern.test(text)) ||
    [...text.matchAll(LONG_RUN)].some(([run]) => /[0-9]/u.test(run) && /[A-Za-z]/u.test(run)) ||
    KEYWORD_PATTERNS.some((pattern) => pattern.test(text)) ||
    [...text.matchAll(DIGIT_RUN)].some(([run]) => digitCount(run) >= CARD_DIGITS_MIN)
  );
};

type RunResult = {
  readonly ok: boolean;
  readonly text: string;
  readonly status: ToolTraceStatus;
  readonly factId?: number;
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
const blockOf = (value: unknown): string => dataBlock('tool-result', JSON.stringify(folded(value)));
/** A block `dataBlock` did not cut (its open tag has no `truncated` mark), so the JSON inside is whole. */
const whole = (block: string): boolean => block.startsWith('<data kind="tool-result">\n');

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
  readonly tool: BuiltinToolId;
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
  /** A refused dev call was logged this turn (one line per turn, not per call: M4-07 security review). */
  devRefusalLogged: boolean;
}

const isBuiltinCall = (message: ToolCallMessage): message is BuiltinCallMessage =>
  BUILTIN_TOOLS.some((tool) => tool === message.name);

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

  const runTopProcesses = (args: BuiltinToolArgs<'get_top_processes'>, state: TurnState): Promise<RunResult> => {
    const cached = state.top.get(args.by);
    if (cached !== undefined) return cached;
    // Parallel cpu + ram siblings share one sample (the reader coalesces); each order runs once per turn.
    const result = deps.reader.topProcesses(args.by, args.limit).then(topResult);
    state.top.set(args.by, result);
    return result;
  };

  const rememberFact = (args: BuiltinToolArgs<'remember_fact'>, turn: TurnTools): RunResult => {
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

  const run = async (call: BuiltinToolCall, state: TurnState): Promise<RunResult> => {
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
    }
  };

  /** The call with its args parsed by the tool's own schema, or undefined. */
  const parseCall = (message: BuiltinCallMessage): BuiltinToolCall | undefined => {
    const parsed = BUILTIN_TOOL_ARGS[message.name].safeParse(message.args);
    // The schema of `message.name` produced these args, so the pair is one `BuiltinToolCall` variant.
    return parsed.success ? ({ name: message.name, args: parsed.data } as BuiltinToolCall) : undefined;
  };

  /** Over a per-turn cap (`BUILTIN_TOOL_TURN_CAPS`, core `overTurnCap`)? */
  const overCap = (state: TurnState, tool: BuiltinToolId): boolean =>
    overTurnCap(
      state.admitted.map((a) => a.tool),
      tool,
    );

  const answer = (message: BuiltinCallMessage, result: RunResult): ToolHandled => ({
    kind: 'answered',
    reply: { type: 'tool-result', id: message.id, callId: message.callId, ok: result.ok, text: result.text },
    trace:
      result.factId === undefined
        ? { tool: message.name, status: result.status }
        : { tool: message.name, status: result.status, factId: result.factId },
  });
  const deny = (message: BuiltinCallMessage): ToolHandled =>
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
        devRefusalLogged: false,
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
      if (!isBuiltinCall(message)) {
        if (!state.devRefusalLogged) deps.log('[tools] dev tool call refused (not wired)');
        state.devRefusalLogged = true;
        return {
          kind: 'refused',
          reply: { type: 'tool-result', id: message.id, callId: message.callId, ok: false, text: TEXT.denied },
        };
      }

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

      const result = await run(call, state);
      // The turn ended (or a new one began) while the tool ran: its result goes nowhere, and a fact it wrote would
      // have no trace or undo in the chat, so it is removed again.
      if (current !== state) {
        if (result.factId !== undefined) removeFact(result.factId);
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
