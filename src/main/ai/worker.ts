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
  return {
    start: () => {
      post({ type: 'ready', uptimeMs: now() });
    },
    onMessage: (raw) => {
      const message = parseMainToWorker(raw);
      if (message === undefined) return;
      switch (message.type) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- one message type until M2-08 adds turns; the switch is the exhaustive dispatch point
        case 'perf-load':
          perfLoad();
          return;
        default: {
          // Exhaustive: a new main→worker message type fails the typecheck here until it is handled. (`.type`, not the
          // message: TypeScript does not narrow a one-member union by its discriminant.)
          const unhandled: never = message.type;
          return unhandled;
        }
      }
    },
  };
}
