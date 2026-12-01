// AI worker port contract (ADR 017 §2): every message between main and the `ai-worker` utility process is a zod
// contract, validated on both sides (worker messages are untrusted for main). M2-02 spike subset: main asks the
// worker to build its providers (`perf-load`, `--perf-ai-load`); the worker reports `ready` and `perf-loaded`.
// M2-08 adds `turn` / `abort` / `tool-result` and the stream messages here.
import { z } from 'zod';

/** Longest duration a worker may report, ms (a cold start or build beyond it is a broken worker, not a number). */
const WORKER_MS_MAX = 5 * 60_000;
/** Most model instances `perf-load` builds (one per provider package, with room to grow). */
const PERF_MODELS_MAX = 8;

const ms = z.number().min(0).max(WORKER_MS_MAX);

const workerToMain = z.discriminatedUnion('type', [
  /** The worker's modules are loaded; `uptimeMs` = its `performance.now()` (time since the process started). */
  z.object({ type: z.literal('ready'), uptimeMs: ms }).strict(),
  z
    .object({ type: z.literal('perf-loaded'), models: z.number().int().min(0).max(PERF_MODELS_MAX), buildMs: ms })
    .strict(),
]);

const mainToWorker = z.discriminatedUnion('type', [z.object({ type: z.literal('perf-load') }).strict()]);

export type WorkerToMain = z.infer<typeof workerToMain>;
export type MainToWorker = z.infer<typeof mainToWorker>;

/** A worker message, or undefined when it is outside the contract. */
export function parseWorkerToMain(raw: unknown): WorkerToMain | undefined {
  const parsed = workerToMain.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** A main message (checked in the worker), or undefined when it is outside the contract. */
export function parseMainToWorker(raw: unknown): MainToWorker | undefined {
  const parsed = mainToWorker.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
