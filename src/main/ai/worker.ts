// AI worker message loop (ADR 017 §2), Electron-free: the entry (`entry.ts`) wires it to `process.parentPort`, tests
// and `tools/eval.ts` (M2-25) drive it directly. `ready` on start, `perf-load` builds the providers (M2-02), and turns
// run one at a time through an injected `TurnRunner` (the entry passes the AI service's, `service.ts`, M2-16).
// Key handling (M2-02 security review m4): the `turn` message's key never enters the request the runner keeps; the
// runner gets it once through `takeKey`, and the loop drops it when it is taken or the turn ends, whichever is first.
// Best effort: a JS string cannot be wiped, the loop only drops its references.
// Runner output is untrusted too (M2-08/09 review): every stream message and the final reply are checked against the
// port contract before they are posted; a message outside it ends the turn as `provider`. After an abort (or such an
// end) the slot stays busy (`draining`) until the runner's `ended` settles, so a runner that ignores its signal can
// never overlap the next turn; a turn arriving meanwhile gets the busy reply (`stopped{provider}`).
import {
  PROBE_CODES,
  parseMainToWorker,
  parseWorkerToMain,
  type MainToWorker,
  type ProbeCode,
  type ProbeMessage,
  type TurnEndCode,
  type TurnMessage,
  type WorkerToMain,
} from '../../shared/ai-worker.ts';
import type { TurnFailure } from '../../content/ai.ts';
import type { Reply } from '../../shared/reply.ts';

/** A turn as the runner sees it: the `turn` message without its key. */
export type TurnRequest = Omit<TurnMessage, 'key'>;

type TurnStream = Extract<WorkerToMain, { type: 'step-start' | 'emotion' | 'delta' | 'tool-call' | 'usage' }>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A stream message of the running turn; the loop adds its id. */
export type TurnEvent = DistributiveOmit<TurnStream, 'id'>;

export type ToolResult = Omit<Extract<MainToWorker, { type: 'tool-result' }>, 'type' | 'id'>;

/** How the runner ended a turn. An abort is the loop's to report (`aborted`), whatever the runner returns after it. */
export type TurnOutcome =
  | { readonly kind: 'done'; readonly reply: Reply }
  /** `retryAfterS`: the provider's `retry-after` of a `busy` end (whole seconds); dropped on any other code. */
  | { readonly kind: 'stopped'; readonly code: TurnFailure; readonly retryAfterS?: number };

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

/** A probe as the runner sees it: the `probe` message without its type, id and key. */
export type ProbeRequest = Omit<ProbeMessage, 'type' | 'id' | 'key'>;
/** `ai:test` (M2-18): one free provider request (`providers.ts` `probeProvider`); the key is for this probe only. */
export type ProbeRunner = (request: ProbeRequest, key: string | undefined) => Promise<ProbeCode>;

/** A runner that ends every turn as `provider` without reading the key (tests; the entry runs `service.ts`). */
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
  /** Runs `probe` messages (the entry passes `probeProvider`'s); absent → every probe answers `provider`. */
  readonly probe?: ProbeRunner;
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

export function createWorkerLoop({ post: postRaw, now, build, runTurn, probe }: WorkerLoopDeps): WorkerLoop {
  let active: ActiveTurn | undefined;
  /** A turn that ended early (abort, invalid output) whose runner has not settled yet: the slot stays busy. */
  let draining: ActiveTurn | undefined;

  /** Posts to main; a closed port (the worker is going away) is not the loop's failure. */
  const post = (message: WorkerToMain): void => {
    try {
      postRaw(message);
    } catch {
      // Nothing to report to: the port is the only channel.
    }
  };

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

  const stopped = (turn: ActiveTurn, code: TurnEndCode): void => {
    end(turn, { type: 'stopped', id: turn.id, code });
  };

  /** Ends `turn` now and signals its runner; the slot drains until the runner settles. */
  const abandon = (turn: ActiveTurn, code: TurnEndCode): void => {
    if (active !== turn) return;
    draining = turn;
    turn.controller.abort();
    stopped(turn, code);
  };

  /** The runner's outcome, checked against the port contract (the runner is untyped at run time): else `provider`. */
  const finish = (turn: ActiveTurn, outcome: TurnOutcome): void => {
    const message = parseWorkerToMain(
      outcome.kind === 'done'
        ? { type: 'done', id: turn.id, reply: outcome.reply }
        : {
            type: 'stopped',
            id: turn.id,
            code: outcome.code,
            ...(outcome.code === 'busy' && outcome.retryAfterS !== undefined
              ? { retryAfterS: outcome.retryAfterS }
              : {}),
          },
    );
    if (message?.type === 'done' || message?.type === 'stopped') end(turn, message);
    else stopped(turn, 'provider');
  };

  const startTurn = (message: TurnMessage): void => {
    // A repeated `turn` for the running id (a duplicate post) is not a new turn.
    if (active?.id === message.id) return;
    if (active !== undefined || draining !== undefined) {
      // One turn at a time (main serializes them); the running or draining one is left alone.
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
        if (active !== turn) return;
        const checked = parseWorkerToMain({ ...event, id: turn.id });
        if (checked === undefined) abandon(turn, 'provider');
        else post(checked);
      },
    };
    let handle: TurnHandle;
    try {
      handle = runTurn(run);
    } catch {
      // Nothing will settle: free the slot even if an invalid emit during the call set it draining (the slot was
      // free when this turn started, so only this turn can be draining here).
      draining = undefined;
      stopped(turn, 'provider');
      return;
    }
    turn.handle = handle;
    void handle.ended
      .then(
        (outcome) => {
          finish(turn, outcome);
        },
        () => {
          stopped(turn, 'provider');
        },
      )
      .catch(() => undefined)
      .finally(() => {
        if (draining === turn) draining = undefined;
      });
  };

  /**
   * Runs one probe beside any turn (probes are independent requests); its key goes to the runner only and is not kept.
   * A throw or an answer outside `PROBE_CODES` is `provider` (no error text crosses the port).
   */
  const runProbe = (message: ProbeMessage): void => {
    const { id, key } = message;
    const request: ProbeRequest = {
      preset: message.preset,
      modelId: message.modelId,
      ...(message.baseUrl === undefined ? {} : { baseUrl: message.baseUrl }),
    };
    const answer = (code: ProbeCode): void => {
      post({ type: 'probe-result', id, code });
    };
    let pending: Promise<ProbeCode>;
    try {
      pending = probe === undefined ? Promise.resolve('provider') : probe(request, key);
    } catch {
      answer('provider');
      return;
    }
    void pending
      .then(
        (code) => {
          answer((PROBE_CODES as readonly unknown[]).includes(code) ? code : 'provider');
        },
        () => {
          answer('provider');
        },
      )
      .catch(() => undefined);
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
        case 'probe':
          runProbe(message);
          return;
        case 'abort': {
          const turn = active;
          if (turn?.id !== message.id) return;
          // `stopped aborted` goes out at once; the slot drains until the runner settles.
          abandon(turn, 'aborted');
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
