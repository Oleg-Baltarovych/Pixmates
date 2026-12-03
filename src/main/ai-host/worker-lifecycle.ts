// The AI worker's lifecycle (ADR 017 §2, D-41, plan M2-18) on top of the generic host `start-worker.ts`:
// - lazy: nothing is forked until the first message; messages wait for the worker's `ready` (a fresh process has no
//   port listener yet; at most `AI_WORKER_QUEUE_MAX`, a further one is refused) and are dropped if it dies before
//   that; a worker silent for `AI_WORKER_READY_TIMEOUT_MS` after the fork is recycled (a loss);
// - unload: with nothing holding it (a running turn, a pending probe, the chat window — `hold`), the worker ends after
//   `AI_UNLOAD_IDLE_MS`, which returns the app to its idle process set; the next message starts it again;
// - restart cap: a crash (or `recycle` of a stuck worker) is a loss; a start is refused while more than
//   `AI_WORKER_RESTARTS.max` losses lie within `AI_WORKER_RESTARTS.windowMs` (the first start plus `max` restarts);
// - quit: `dispose` ends it quietly for good.
import {
  AI_UNLOAD_IDLE_MS,
  AI_WORKER_QUEUE_MAX,
  AI_WORKER_READY_TIMEOUT_MS,
  AI_WORKER_RESTARTS,
} from '../../content/ai.ts';
import type { MainToWorker, WorkerToMain } from '../../shared/ai-worker.ts';
import { startWorker, type WorkerChild, type WorkerHandle } from './start-worker.ts';

export interface AiWorkerDeps {
  /** Forks the worker (`utilityProcess.fork(path, [], aiWorkerForkOptions(aiWorkerEnv(process.env)))`). */
  readonly fork: () => WorkerChild;
  /** A contract-valid worker message other than `ready` and `error` (the lifecycle's own: held messages flush, the code is logged). */
  readonly onMessage: (message: Exclude<WorkerToMain, { type: 'ready' | 'error' }>) => void;
  /**
   * The worker went away with work possibly in flight: it exited on its own, or `recycle` ended it. Whatever it was
   * doing will never answer (the consumer ends its turn and probes). Not called for an idle unload or `dispose`.
   */
  readonly onLost: () => void;
  /** Monotonic ms (`performance.now()`): the restart window. */
  readonly clock: () => number;
  readonly log: (line: string) => void;
}

/** What holds the worker loaded: the running turn, the chat window, a pending `ai:test` probe. */
export type WorkerHold = 'turn' | 'window' | `probe:${string}`;

export interface AiWorker {
  /** Whether a worker process is up (forked and not ended). */
  readonly running: boolean;
  /**
   * Posts `message`, starting the worker first when none runs (held until `ready`). False when it cannot be sent: the
   * restart cap refuses a start, the pre-ready queue is full, or after `dispose`. A message that only makes sense to a
   * running worker (an `abort`) is posted only when `running` (posting forks one).
   */
  post(message: MainToWorker): boolean;
  /** Something that needs the worker loaded starts or stops holding it. */
  hold(name: WorkerHold, held: boolean): void;
  /** Ends a worker that stopped answering (main's turn timeout): a loss, counted toward the restart cap. */
  recycle(): void;
  /** At quit: ends it quietly; nothing starts afterwards. */
  dispose(): void;
}

export function createAiWorker(deps: AiWorkerDeps): AiWorker {
  let handle: WorkerHandle | undefined;
  /** Messages for a worker that has not said `ready` yet; undefined once it has. */
  let queue: MainToWorker[] | undefined;
  let unloadTimer: ReturnType<typeof setTimeout> | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const holds = new Set<WorkerHold>();
  /** When the worker was lost (`clock`), within the restart window. */
  let losses: number[] = [];

  const clearUnload = (): void => {
    if (unloadTimer !== undefined) clearTimeout(unloadTimer);
    unloadTimer = undefined;
  };

  const clearReady = (): void => {
    if (readyTimer !== undefined) clearTimeout(readyTimer);
    readyTimer = undefined;
  };

  /** Ends the current worker (if any) and forgets it; quiet (no `onLost`). */
  const end = (): void => {
    clearUnload();
    clearReady();
    const current = handle;
    handle = undefined;
    queue = undefined;
    current?.kill();
  };

  /** Arms the unload when a worker runs and nothing holds it; else clears it. */
  const armUnload = (): void => {
    clearUnload();
    if (handle === undefined || holds.size > 0) return;
    unloadTimer = setTimeout(() => {
      unloadTimer = undefined;
      if (holds.size === 0) end();
    }, AI_UNLOAD_IDLE_MS);
  };

  const lose = (): void => {
    losses.push(deps.clock());
    deps.onLost();
  };

  const start = (): boolean => {
    const now = deps.clock();
    losses = losses.filter((at) => now - at < AI_WORKER_RESTARTS.windowMs);
    if (losses.length > AI_WORKER_RESTARTS.max) {
      deps.log('[ai] worker not restarted: too many crashes');
      return false;
    }
    queue = [];
    /** Set by the fork wrapper (a closure, so an object the checker does not narrow). */
    const fork = { failed: false };
    // Callbacks run only after `startWorker` returned (events of the forked child), so `started` is set by then.
    const started: WorkerHandle = startWorker({
      fork: () => {
        try {
          return deps.fork();
        } catch (error: unknown) {
          fork.failed = true;
          throw error;
        }
      },
      onMessage: (message) => {
        // A message from a worker already replaced (its exit raced a new start) is not this one's.
        if (handle !== started) return;
        if (message.type === 'ready') {
          clearReady();
          const held = queue ?? [];
          queue = undefined;
          for (const queued of held) started.post(queued);
          return;
        }
        if (message.type === 'error') {
          deps.log(`[ai] worker error: ${message.code}`);
          return;
        }
        deps.onMessage(message);
      },
      onExit: () => {
        if (handle !== started) return;
        handle = undefined;
        queue = undefined;
        clearUnload();
        clearReady();
        lose();
      },
      log: deps.log,
    });
    if (fork.failed) {
      // `startWorker` logged it; nothing runs, so nothing will answer: a loss like a crash at start.
      queue = undefined;
      losses.push(deps.clock());
      return false;
    }
    handle = started;
    readyTimer = setTimeout(() => {
      readyTimer = undefined;
      if (handle !== started || queue === undefined) return;
      deps.log('[ai] worker not ready in time: recycled');
      end();
      lose();
    }, AI_WORKER_READY_TIMEOUT_MS);
    return true;
  };

  return {
    get running() {
      return handle !== undefined;
    },
    post(message) {
      if (disposed) return false;
      if (handle === undefined && !start()) return false;
      if (queue !== undefined) {
        if (queue.length >= AI_WORKER_QUEUE_MAX) {
          deps.log('[ai] worker queue full: message refused');
          return false;
        }
        queue.push(message);
      } else handle?.post(message);
      armUnload();
      return true;
    },
    hold(name, held) {
      if (held) holds.add(name);
      else holds.delete(name);
      armUnload();
    },
    recycle() {
      if (handle === undefined) return;
      end();
      lose();
    },
    dispose() {
      disposed = true;
      holds.clear();
      end();
    },
  };
}
