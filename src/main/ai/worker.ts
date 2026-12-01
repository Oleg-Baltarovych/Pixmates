// AI worker message loop (ADR 017 §2), Electron-free: the entry (`entry.ts`) wires it to `process.parentPort`, tests
// and `tools/eval.ts` (M2-25) drive it directly. M2-02 spike: `ready` on start, `perf-load` builds the providers.
// M2-16 adds turns (one at a time, abort, no key kept after a turn).
import { parseMainToWorker, type WorkerToMain } from '../../shared/ai-worker.ts';

export interface WorkerLoopDeps {
  readonly post: (message: WorkerToMain) => void;
  /** Milliseconds since the worker process started (`performance.now()`). */
  readonly now: () => number;
  /** Builds the provider model instances (`perf-load.ts`). */
  readonly build: () => readonly unknown[];
}

export interface WorkerLoop {
  /** Announces that the worker's modules are loaded. */
  readonly start: () => void;
  /** One message from main; anything outside the contract is ignored. */
  readonly onMessage: (raw: unknown) => void;
}

export function createWorkerLoop({ post, now, build }: WorkerLoopDeps): WorkerLoop {
  return {
    start: () => {
      post({ type: 'ready', uptimeMs: now() });
    },
    onMessage: (raw) => {
      const message = parseMainToWorker(raw);
      if (message === undefined) return;
      const startedAt = now();
      const models = build();
      post({ type: 'perf-loaded', models: models.length, buildMs: now() - startedAt });
    },
  };
}
