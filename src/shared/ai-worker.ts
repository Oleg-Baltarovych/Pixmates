// AI worker port contract (ADR 017 §2, plan M2 Design → Shared): every message between main and the `ai-worker`
// utility process is a zod contract, validated on both sides (worker messages are untrusted for main). Every object is
// strict (an unknown field is refused) and every string, array and number is bounded (`AI_WORKER_LIMITS`).
// - main → worker: `turn` (the only message carrying an API key, for that turn only: the worker keeps none after it
//   ends, `main/ai/worker.ts`), `abort{id}`, `tool-result{id, callId, ok, text}` (M-MCP may add `taint`), and
//   `perf-load` — the measurement path of `pnpm perf --ai-load` (M2-20), sent only under the production switch
//   `--perf-ai-load` that nothing in the product sets (`ai-host/worker-process.ts`).
// - worker → main: `ready`, `perf-loaded`, `error{code}` (the worker itself failed), and per turn `emotion`, `delta`,
//   `tool-call{step}` (AI SDK step index, D-43), `usage`, then exactly one end: `done{reply}` or
//   `stopped{code: TurnFailure | 'aborted'}`. Codes only, never SDK text (it can echo a key, a base URL or a header).
// Shared must not import core values: the taint schema mirrors `core/tools/policy.ts` `TaintSource` (checked by type).
import { z } from 'zod';
import { CHAT_EMOTIONS } from '../content/ai-actions.ts';
import { BUILTIN_TOOLS, SAY_MAX, TURN_FAILURES } from '../content/ai.ts';
import { PRESET_IDS, PROVIDER_PRESETS, type PresetId } from '../content/providers.ts';
import type { TaintSource } from '../core/tools/policy.ts';
import type { TokenUsage } from './cost.ts';
import { AI_WORKER_LIMITS as LIMITS } from './limits.ts';
import { safeReplySchema } from './reply.ts';

const ms = z.number().min(0).max(LIMITS.msMax);

/** Why the worker itself failed (not a turn). */
export const WORKER_ERROR_CODES = ['build-failed'] as const;

/**
 * How a turn ended without an answer: a failure (`TURN_FAILURES`, content) or an explicit `aborted` (the user or a
 * `EndChat`; the `abort` line moment, not an error). A worker crash after the `AI_WORKER_RESTARTS` cap is main's to
 * map: `provider` → the `error` line.
 */
export const TURN_END_CODES = [...TURN_FAILURES, 'aborted'] as const;
export type TurnEndCode = (typeof TURN_END_CODES)[number];

/** A turn id (main's) or a provider tool call id: printable ASCII without spaces, bounded. */
const id = z
  .string()
  .regex(/^[\x21-\x7e]+$/)
  .max(LIMITS.idMax);
const step = z.number().int().min(0).max(LIMITS.stepMax);
const tokens = z.number().int().min(0).max(LIMITS.tokensMax);
/** Server ids are main's registry UUIDs; bounded like any id. */
const serverId = id;

const taintSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('external') }).strict(),
  z.object({ kind: z.literal('history'), serverId }).strict(),
  z.object({ kind: z.literal('mcp-result'), serverId }).strict(),
]) satisfies z.ZodType<TaintSource>;

const usage = z
  .object({
    inputTokens: tokens,
    cacheReadTokens: tokens,
    cacheWriteTokens: tokens,
    outputTokens: tokens,
    reasoningTokens: tokens,
  })
  .strict()
  .refine((u) => u.cacheReadTokens + u.cacheWriteTokens <= u.inputTokens && u.reasoningTokens <= u.outputTokens, {
    message: 'usage details exceed their totals',
  }) satisfies z.ZodType<TokenUsage>;

/** Tool arguments: a JSON object whose serialized form is bounded. */
const toolArgs = z
  .record(z.string(), z.json())
  .refine((args) => JSON.stringify(args).length <= LIMITS.toolArgsMax, { message: 'tool args too large' });

const workerToMain = z.discriminatedUnion('type', [
  /** The worker's modules are loaded; `uptimeMs` = its `performance.now()` (time since the process started). */
  z.object({ type: z.literal('ready'), uptimeMs: ms }).strict(),
  z
    .object({
      type: z.literal('perf-loaded'),
      models: z.number().int().min(0).max(LIMITS.perfModelsMax),
      buildMs: ms,
    })
    .strict(),
  z.object({ type: z.literal('error'), code: z.enum(WORKER_ERROR_CODES) }).strict(),
  /** The reply's emotion, as soon as it streams (it comes first). */
  z.object({ type: z.literal('emotion'), id, emotion: z.enum(CHAT_EMOTIONS) }).strict(),
  /** The next piece of `say`. */
  z.object({ type: z.literal('delta'), id, text: z.string().min(1).max(SAY_MAX) }).strict(),
  /** A built-in tool call to run in main; main answers with `tool-result{callId}`. */
  z
    .object({ type: z.literal('tool-call'), id, callId: id, step, name: z.enum(BUILTIN_TOOLS), args: toolArgs })
    .strict(),
  /** One step's tokens (main counts the budget and the cost from these). */
  z.object({ type: z.literal('usage'), id, step, usage }).strict(),
  z.object({ type: z.literal('done'), id, reply: safeReplySchema }).strict(),
  z.object({ type: z.literal('stopped'), id, code: z.enum(TURN_END_CODES) }).strict(),
]);

const presetKind = (preset: PresetId): 'cloud' | 'local' | 'custom' => PROVIDER_PRESETS[preset].kind;

/**
 * One chat turn. The key goes only where it is needed: a cloud preset must have one and no base URL (the SDK's own
 * endpoint); a local preset has none and needs its base URL; a custom endpoint needs a base URL, its key is optional.
 * The https / loopback rule for base URLs is enforced where the provider is built (M2-14).
 */
const turn = z
  .object({
    type: z.literal('turn'),
    id,
    preset: z.enum(PRESET_IDS),
    modelId: z.string().min(1).max(LIMITS.modelIdMax),
    baseUrl: z.url().max(LIMITS.baseUrlMax).optional(),
    /** Printable ASCII only: a key goes into an HTTP header. */
    key: z
      .string()
      .regex(/^[\x21-\x7e]+$/)
      .max(LIMITS.keyMax)
      .optional(),
    system: z.string().max(LIMITS.systemMax),
    messages: z
      .array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(LIMITS.messageTextMax) }).strict())
      .min(1)
      .max(LIMITS.messagesMax)
      .refine((messages) => messages.at(-1)?.role === 'user', { message: 'the last message is the user’s' }),
    /** Built-in tools offered at step 0 (`planTurn` `toolsAfter(taint)`); the worker narrows them per step. */
    tools: z
      .array(z.enum(BUILTIN_TOOLS))
      .max(BUILTIN_TOOLS.length)
      .refine((tools) => new Set(tools).size === tools.length, { message: 'duplicate tool' }),
    /** The policy taint at turn start (`planTurn`); `prepareStep` adds `taintAfterStep` of completed steps (M2-16). */
    taint: z.array(taintSource).max(LIMITS.taintMax),
    /** `planTurn` `maxSteps` (`stepCap`). */
    maxSteps: z
      .number()
      .int()
      .min(1)
      .max(LIMITS.stepMax + 1),
  })
  .strict()
  .refine(
    (t) => {
      switch (presetKind(t.preset)) {
        case 'cloud':
          return t.key !== undefined && t.baseUrl === undefined;
        case 'local':
          return t.key === undefined && t.baseUrl !== undefined;
        case 'custom':
          return t.baseUrl !== undefined;
      }
    },
    { message: 'key / base URL do not match the preset' },
  );

const mainToWorker = z.union([
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('perf-load') }).strict(),
    z.object({ type: z.literal('abort'), id }).strict(),
    z
      .object({
        type: z.literal('tool-result'),
        id,
        callId: id,
        ok: z.boolean(),
        text: z.string().max(LIMITS.toolResultTextMax),
      })
      .strict(),
  ]),
  turn,
]);

export type WorkerToMain = z.infer<typeof workerToMain>;
export type MainToWorker = z.infer<typeof mainToWorker>;
export type TurnMessage = z.infer<typeof turn>;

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
