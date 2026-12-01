// AI worker port contract (ADR 017 §2): every message between main and the `ai-worker` utility process is a zod
// contract, validated on both sides (worker messages are untrusted for main). M2-02 spike subset: main asks the
// worker to build its providers (`perf-load`); the worker reports `ready`, `perf-loaded` or an `error` code.
// `perf-load` stays: it is the measurement path of `pnpm perf --ai-load` (the AI-loaded budget, M2-20), and main sends
// it only under the production switch `--perf-ai-load`, which nothing in the product sets (`ai-host/worker-process.ts`).
// M2-08 adds `turn` / `abort` / `tool-result` and the stream messages here.
import { z } from 'zod';
import { AI_WORKER_LIMITS } from './limits.ts';

const ms = z.number().min(0).max(AI_WORKER_LIMITS.msMax);

/** Why the worker failed. A code only: SDK error text can echo a key, a base URL or a header. */
export const WORKER_ERROR_CODES = ['build-failed'] as const;

const workerToMain = z.discriminatedUnion('type', [
  /** The worker's modules are loaded; `uptimeMs` = its `performance.now()` (time since the process started). */
  z.object({ type: z.literal('ready'), uptimeMs: ms }).strict(),
  z
    .object({
      type: z.literal('perf-loaded'),
      models: z.number().int().min(0).max(AI_WORKER_LIMITS.perfModelsMax),
      buildMs: ms,
    })
    .strict(),
  z.object({ type: z.literal('error'), code: z.enum(WORKER_ERROR_CODES) }).strict(),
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
