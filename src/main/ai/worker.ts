// AI worker message loop (ADR 017 §2), Electron-free: the entry (`entry.ts`) wires it to `process.parentPort`, tests
// and `tools/eval.ts` (M2-25) drive it directly. `ready` on start, `perf-load` builds the providers (M2-02), and turns
// run one at a time through an injected `TurnRunner` (M2-16 supplies the real one, `service.ts`).
// Key handling (M2-02 security review m4): the `turn` message's key never enters the request the runner keeps; the
// runner gets it once through `takeKey`, and the loop drops it when it is taken or the turn ends, whichever is first.
import {
  parseMainToWorker,
  type MainToWorker,
  type TurnEndCode,
  type TurnMessage,
  type WorkerToMain,
} from '../../shared/ai-worker.ts';
import type { TurnFailure } from '../../content/ai.ts';
import type { Reply } from '../../shared/reply.ts';

/** A turn as the runner sees it: the `turn` message without its key. */
export type TurnRequest = Omit<TurnMessage, 'key'>;

type TurnStream = Extract<WorkerToMain, { type: 'emotion' | 'delta' | 'tool-call' | 'usage' }>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A stream message of the running turn; the loop adds its id. */
export type TurnEvent = DistributiveOmit<TurnStream, 'id'>;

export type ToolResult = Omit<Extract<MainToWorker, { type: 'tool-result' }>, 'type' | 'id'>;

/** How the runner ended a turn. An abort is the loop's to report (`aborted`), whatever the runner returns after it. */
export type TurnOutcome =
  { readonly kind: 'done'; readonly reply: Reply } | { readonly kind: 'stopped'; readonly code: TurnFailure };

export interface TurnRun {
  readonly turn: TurnRequest;
  /** The turn's API key the first time; undefined after that, after the turn ends, and for a keyless preset. */
  readonly takeKey: () => string | undefined;
  /** Aborted on `abort{id}`; the runner ends its stream with it. */
  readonly signal: AbortSignal;
  /** Posts a stream message for this turn; dropped once the turn has ended or was aborted. */
  readonly emit: (event: TurnEvent) => void;
}

export interface TurnHandle {
  /** Settles once; a rejection ends the turn as `provider` (its text is never posted). */
  readonly ended: Promise<TurnOutcome>;
  /** A `tool-result` main sent for this turn. */
  readonly toolResult: (result: ToolResult) => void;
}

export type TurnRunner = (run: TurnRun) => TurnHandle;

/** The runner until M2-16 wires the AI service: every turn ends as `provider`, the key is never read. */
export const refuseTurns: TurnRunner = () => ({
  ended: Promise.resolve({ kind: 'stopped', code: 'provider' }),
  toolResult: () => undefined,
});

export interface WorkerLoopDeps {
  readonly post: (message: WorkerToMain) => void;
  /** Milliseconds since the worker process started (`performance.now()`). */
  readonly now: () => number;
  /** Builds the provider model instances (`perf-load.ts`). */
  readonly build: () => readonly unknown[];
  readonly runTurn: TurnRunner;
}

export interface WorkerLoop {
  /** Announces that the worker's modules are loaded. */
  readonly start: () => void;
  /** One message from main; anything outside the contract is ignored. */
  readonly onMessage: (raw: unknown) => void;
}

interface ActiveTurn {
  readonly id: string;
  readonly controller: AbortController;
  /** Drops the key if the runner has not taken it. */
  readonly dropKey: () => void;
  handle?: TurnHandle;
}

export function createWorkerLoop({ post, now, build, runTurn }: WorkerLoopDeps): WorkerLoop {
  let active: ActiveTurn | undefined;

  const perfLoad = (): void => {
    const startedAt = now();
    let models: readonly unknown[];
    try {
      models = build();
    } catch {
      // The code only: the error's text may carry a key, a base URL or a header.
      post({ type: 'error', code: 'build-failed' });
      return;
    }
    post({ type: 'perf-loaded', models: models.length, buildMs: now() - startedAt });
  };

  /** Ends `turn` once, if it is still the active one: frees the slot, drops the key, posts the end. */
  const end = (turn: ActiveTurn, message: WorkerToMain): void => {
    turn.dropKey();
    if (active !== turn) return;
    active = undefined;
    post(message);
  };

  const finish = (turn: ActiveTurn, outcome: TurnOutcome): void => {
    end(
      turn,
      outcome.kind === 'done'
        ? { type: 'done', id: turn.id, reply: outcome.reply }
        : { type: 'stopped', id: turn.id, code: outcome.code },
    );
  };

  const stopped = (turn: ActiveTurn, code: TurnEndCode): void => {
    end(turn, { type: 'stopped', id: turn.id, code });
  };

  const startTurn = (message: TurnMessage): void => {
    if (active !== undefined) {
      // One turn at a time (main serializes them); the running one is left alone.
      post({ type: 'stopped', id: message.id, code: 'provider' });
      return;
    }
    const { key, ...request } = message;
    let held = key;
    const turn: ActiveTurn = {
      id: request.id,
      controller: new AbortController(),
      dropKey: () => {
        held = undefined;
      },
    };
    active = turn;
    const run: TurnRun = {
      turn: request,
      takeKey: () => {
        const taken = held;
        held = undefined;
        return taken;
      },
      signal: turn.controller.signal,
      emit: (event) => {
        if (active === turn) post({ ...event, id: turn.id });
      },
    };
    try {
      turn.handle = runTurn(run);
    } catch {
      stopped(turn, 'provider');
      return;
    }
    turn.handle.ended.then(
      (outcome) => {
        finish(turn, outcome);
      },
      () => {
        stopped(turn, 'provider');
      },
    );
  };

  return {
    start: () => {
      post({ type: 'ready', uptimeMs: now() });
    },
    onMessage: (raw) => {
      const message = parseMainToWorker(raw);
      if (message === undefined) return;
      switch (message.type) {
        case 'perf-load':
          perfLoad();
          return;
        case 'turn':
          startTurn(message);
          return;
        case 'abort': {
          const turn = active;
          if (turn?.id !== message.id) return;
          turn.controller.abort();
          stopped(turn, 'aborted');
          return;
        }
        case 'tool-result': {
          if (active?.id !== message.id) return;
          active.handle?.toolResult({ callId: message.callId, ok: message.ok, text: message.text });
          return;
        }
        default: {
          // Exhaustive: a new main→worker message type fails the typecheck here until it is handled.
          const unhandled: never = message;
          return unhandled;
        }
      }
    },
  };
}
