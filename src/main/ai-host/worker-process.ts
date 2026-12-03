// The AI utility process from main's side (ADR 017 §2, plan M2-02): the fork inputs (an explicit minimal env —
// Electron's default is the full `process.env`: keys, proxies, `NODE_OPTIONS`, provider env fallbacks — and piped
// stdio) and the production measurement switch `--perf-ai-load` (worker started after ready, providers built, no
// request), a thin consumer of the generic host `start-worker.ts`. The chat controller (M2-18) adds lazy start,
// unload after `AI_UNLOAD_IDLE_MS` and the restart cap on that host.
import { startWorker, type WorkerChild } from './start-worker.ts';

/** The worker bundle next to `index.js` in out/main (electron-vite entry `ai-worker`). */
export const AI_WORKER_FILE = 'ai-worker.js';
/** `ProcessMetric.name` of the worker in `app.getAppMetrics()`. */
const AI_WORKER_SERVICE_NAME = 'Pixmates AI';

/** A drive-letter absolute path (no share, device or relative form). */
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/**
 * The worker's whole environment: only `SystemRoot` (Winsock needs it for the provider requests), when it is a
 * drive-absolute path. Nothing else crosses: no API keys or provider base URLs, no proxies, no `NODE_OPTIONS`.
 * Windows env names are case-insensitive, so it is looked up in any case.
 */
export function aiWorkerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'systemroot');
  const value = key === undefined ? undefined : env[key];
  return value !== undefined && DRIVE_ABSOLUTE.test(value) ? { SystemRoot: value } : {};
}

/** `utilityProcess.fork` options for the worker. */
export function aiWorkerForkOptions(env: Record<string, string>): {
  serviceName: string;
  stdio: 'pipe';
  env: Record<string, string>;
} {
  return { serviceName: AI_WORKER_SERVICE_NAME, stdio: 'pipe', env };
}

/** `--perf-ai-load` (exact switch, no value): `pnpm perf --ai-load`. Nothing in the product sets it. */
export const perfAiLoadArg = (argv: readonly string[]): boolean => argv.includes('--perf-ai-load');

export interface PerfAiLoadDeps {
  /** Forks the worker (`utilityProcess.fork(path, [], aiWorkerForkOptions(aiWorkerEnv(process.env)))`). */
  readonly fork: () => WorkerChild;
  /** Monotonic ms (`performance.now()`). */
  readonly now: () => number;
  readonly log: (line: string) => void;
}

const fixed = (ms: number): string => ms.toFixed(0);

/**
 * `--perf-ai-load`: forks the worker, asks it to build its providers once it is ready, and logs the cold start
 * (fork → spawn, fork → ready, provider build, fork → built). The worker then stays alive until `dispose` (quit).
 */
export function startPerfAiLoad({ fork, now, log }: PerfAiLoadDeps): { dispose: () => void } {
  const forkedAt = now();
  let spawnedAt: number | undefined;
  let readyAt: number | undefined;
  let uptimeMs = 0;
  let errorLogged = false;
  const worker = startWorker({
    fork,
    onSpawn: () => {
      spawnedAt = now();
    },
    onMessage: (message) => {
      switch (message.type) {
        case 'ready':
          // `startWorker` hands on one `ready` only; the guard keeps this consumer correct on its own too.
          if (readyAt !== undefined) return;
          readyAt = now();
          uptimeMs = message.uptimeMs;
          worker.post({ type: 'perf-load' });
          return;
        case 'perf-loaded': {
          const builtAt = now();
          log(
            `[ai] perf-ai-load: spawn ${fixed((spawnedAt ?? builtAt) - forkedAt)} ms, ` +
              `worker ready ${fixed((readyAt ?? builtAt) - forkedAt)} ms (worker uptime ${fixed(uptimeMs)} ms), ` +
              `${String(message.models)} models built in ${fixed(message.buildMs)} ms, cold start ${fixed(builtAt - forkedAt)} ms`,
          );
          return;
        }
        case 'error':
          // Once: a looping worker must not flood the log. The code is from the contract enum, never worker text.
          if (errorLogged) return;
          errorLogged = true;
          log(`[ai] worker error: ${message.code}`);
          return;
        // The perf run sends no turn or probe, so none of their messages arrive; the chat controller handles these.
        case 'step-start':
        case 'emotion':
        case 'delta':
        case 'tool-call':
        case 'usage':
        case 'done':
        case 'stopped':
        case 'probe-result':
          return;
        default: {
          // Exhaustive: a new worker→main message type fails the typecheck here until it is handled.
          const unhandled: never = message;
          return unhandled;
        }
      }
    },
    // `startWorker` already logged the exit; the perf run has nothing to restart.
    onExit: () => undefined,
    log,
  });
  return { dispose: worker.kill };
}
