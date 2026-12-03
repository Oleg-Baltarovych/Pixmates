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

/** Cold starts `--perf-ai-load` times in a row (M2-20); the median goes into the perf report, the last worker stays. */
export const PERF_AI_COLD_STARTS = 5;

export interface PerfAiLoadDeps {
  /** Forks the worker (`utilityProcess.fork(path, [], aiWorkerForkOptions(aiWorkerEnv(process.env)))`). */
  readonly fork: () => WorkerChild;
  /** Monotonic ms (`performance.now()`). */
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** How many cold starts to time (default `PERF_AI_COLD_STARTS`). */
  readonly samples?: number;
}

const fixed = (ms: number): string => ms.toFixed(0);

/**
 * `--perf-ai-load`: times `samples` cold starts one after another — fork, providers built once it is ready (fork →
 * spawn, fork → ready, provider build, fork → built), one log line each — ending each worker but the last and forking
 * the next only after the previous one exited. The last worker then stays loaded until `dispose` (quit), the
 * AI-loaded steady state `pnpm perf --ai-load` measures. An error or an unexpected exit ends the series.
 */
export function startPerfAiLoad({ fork, now, log, samples = PERF_AI_COLD_STARTS }: PerfAiLoadDeps): {
  dispose: () => void;
} {
  let disposed = false;
  let errorLogged = false;
  let current: { kill: () => void } = { kill: () => undefined };

  const run = (index: number): void => {
    const forkedAt = now();
    let spawnedAt: number | undefined;
    let readyAt: number | undefined;
    let uptimeMs = 0;
    let child: WorkerChild | undefined;
    const worker = startWorker({
      fork: () => {
        child = fork();
        return child;
      },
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
              `[ai] perf-ai-load #${String(index + 1)}/${String(samples)}: spawn ${fixed((spawnedAt ?? builtAt) - forkedAt)} ms, ` +
                `worker ready ${fixed((readyAt ?? builtAt) - forkedAt)} ms (worker uptime ${fixed(uptimeMs)} ms), ` +
                `${String(message.models)} models built in ${fixed(message.buildMs)} ms, cold start ${fixed(builtAt - forkedAt)} ms`,
            );
            if (index + 1 >= samples || child === undefined) return;
            // The next cold start only once this process is gone, so two workers never overlap in a sample.
            child.on('exit', () => {
              if (!disposed) run(index + 1);
            });
            worker.kill();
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
    current = worker;
  };

  run(0);
  return {
    dispose: () => {
      disposed = true;
      current.kill();
    },
  };
}
