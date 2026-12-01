// The AI worker process from main's side, generic (ADR 017 §2; M2-02 review): fork, drain the piped stdio, validate
// every worker message (untrusted for main), `ready` at most once, report an unexpected exit, kill idempotently.
// Consumers decide what to do with the messages: `--perf-ai-load` today (`worker-process.ts`); the chat controller
// (M2-18) adds lazy start, unload after `AI_UNLOAD_IDLE_MS` and the restart cap on top of this.
import { parseWorkerToMain, type MainToWorker, type WorkerToMain } from '../../shared/ai-worker.ts';

/** The slice of Electron's `UtilityProcess` used here (lets tests pass a fake). */
// Separate overloads on purpose: `UtilityProcess.on` is overloaded per event.
export interface WorkerChild {
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  kill(): boolean;
  readonly stdout: { resume(): unknown } | null;
  readonly stderr: { resume(): unknown } | null;
}

export interface StartWorkerDeps {
  /** Forks the worker (`utilityProcess.fork(path, [], aiWorkerForkOptions(aiWorkerEnv(process.env)))`). */
  readonly fork: () => WorkerChild;
  /** The process is running (Electron's `spawn`). */
  readonly onSpawn?: () => void;
  /** A contract-valid worker message; a repeated `ready` is dropped before it gets here. */
  readonly onMessage: (message: WorkerToMain) => void;
  /** The worker exited without `kill` (a crash, or it ended itself). Not called after `kill`. */
  readonly onExit: (code: number) => void;
  readonly log: (line: string) => void;
}

export interface WorkerHandle {
  /** Posts to a live worker; a no-op once it exited or was killed. */
  readonly post: (message: MainToWorker) => void;
  /** Ends the worker; idempotent, and quiet (no `onExit`). */
  readonly kill: () => void;
}

const DEAD: WorkerHandle = { post: () => undefined, kill: () => undefined };

export function startWorker({ fork, onSpawn, onMessage, onExit, log }: StartWorkerDeps): WorkerHandle {
  let child: WorkerChild;
  try {
    child = fork();
  } catch (error: unknown) {
    // The name only: a fork error's message can carry a path.
    log(`[ai] worker fork failed: ${error instanceof Error ? error.name : 'unknown'}`);
    return DEAD;
  }
  let alive = true;
  let killed = false;
  let ready = false;
  // Discarded: the worker logs nothing a user needs, and an undrained pipe could block it.
  child.stdout?.resume();
  child.stderr?.resume();
  child.on('spawn', () => {
    onSpawn?.();
  });
  child.on('message', (raw) => {
    if (killed) return;
    const message = parseWorkerToMain(raw);
    if (message === undefined) {
      log('[ai] worker message refused');
      return;
    }
    if (message.type === 'ready') {
      if (ready) {
        log('[ai] worker said ready twice (ignored)');
        return;
      }
      ready = true;
    }
    onMessage(message);
  });
  child.on('exit', (code) => {
    alive = false;
    if (killed) return;
    log(`[ai] worker exited (code ${String(code)})`);
    onExit(code);
  });
  return {
    post: (message) => {
      if (alive && !killed) child.postMessage(message);
    },
    kill: () => {
      if (killed) return;
      killed = true;
      if (alive) child.kill();
    },
  };
}
