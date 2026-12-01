// The AI utility process from main's side (ADR 017 §2, plan M2-02). Main forks `out/main/ai-worker.js` with an explicit
// minimal env (Electron's default is the full `process.env`: keys, proxies, `NODE_OPTIONS`, provider env fallbacks),
// piped stdio it drains, and validates every message the worker sends. M2-02 uses it for the production measurement
// switch `--perf-ai-load` only (worker started after ready, providers built, no request); the chat controller
// (M2-18) takes over the lifecycle: lazy start, unload after `AI_UNLOAD_IDLE_MS`, restart cap.
import { parseWorkerToMain } from '../../shared/ai-worker.ts';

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
  let child: WorkerChild;
  try {
    child = fork();
  } catch (error: unknown) {
    log(`[ai] worker fork failed: ${error instanceof Error ? error.name : 'unknown'}`);
    return { dispose: () => undefined };
  }
  let alive = true;
  let disposed = false;
  let spawnedAt: number | undefined;
  let readyAt: number | undefined;
  let uptimeMs = 0;
  // Discarded: the worker logs nothing a user needs, and an undrained pipe could block it.
  child.stdout?.resume();
  child.stderr?.resume();
  child.on('spawn', () => {
    spawnedAt = now();
  });
  child.on('message', (raw) => {
    const message = parseWorkerToMain(raw);
    if (message === undefined) {
      log('[ai] worker message refused');
      return;
    }
    if (message.type === 'ready') {
      readyAt = now();
      uptimeMs = message.uptimeMs;
      child.postMessage({ type: 'perf-load' });
      return;
    }
    const builtAt = now();
    log(
      `[ai] perf-ai-load: spawn ${fixed((spawnedAt ?? builtAt) - forkedAt)} ms, ` +
        `worker ready ${fixed((readyAt ?? builtAt) - forkedAt)} ms (worker uptime ${fixed(uptimeMs)} ms), ` +
        `${String(message.models)} models built in ${fixed(message.buildMs)} ms, cold start ${fixed(builtAt - forkedAt)} ms`,
    );
  });
  child.on('exit', (code) => {
    alive = false;
    if (!disposed) log(`[ai] worker exited (code ${String(code)})`);
  });
  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (alive) child.kill();
    },
  };
}
