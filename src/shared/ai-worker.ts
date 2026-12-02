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

/** One policy taint source; also `messages.taint` on read (`storage/db.ts`). */
export const taintSourceSchema = z.discriminatedUnion('kind', [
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

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

const isPlainObject = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Whether `value` is a plain JSON object nested at most `toolArgsDepthMax` containers deep and at most `toolArgsMax`
 * characters as JSON. Walked with an explicit stack and a running size estimate (a lower bound of the JSON length), so
 * deep nesting, a cycle or a huge array is refused early, without recursion; `JSON.stringify` runs only on a value
 * that passed the walk, for the exact size.
 */
function isToolArgs(value: unknown): value is Readonly<Record<string, JsonValue>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !isPlainObject(value)) return false;
  const stack: { readonly value: unknown; readonly depth: number }[] = [{ value, depth: 1 }];
  let chars = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const v = item.value;
    if (v === null || typeof v === 'boolean') chars += 4;
    else if (typeof v === 'number') {
      if (!Number.isFinite(v)) return false;
      chars += 1;
    } else if (typeof v === 'string') chars += v.length + 2;
    else if (typeof v === 'object') {
      if (item.depth > LIMITS.toolArgsDepthMax) return false;
      if (!Array.isArray(v) && !isPlainObject(v)) return false;
      // Keys with their quotes and colon (an array's are not serialized), one comma or bracket per element.
      const entries: readonly (readonly [string, unknown])[] = Array.isArray(v)
        ? v.map((element): [string, unknown] => ['', element])
        : Object.entries(v);
      chars += 1 + entries.length;
      if (chars > LIMITS.toolArgsMax) return false;
      for (const [key, element] of entries) {
        if (!Array.isArray(v)) chars += key.length + 3;
        stack.push({ value: element, depth: item.depth + 1 });
      }
    } else return false;
    if (chars > LIMITS.toolArgsMax) return false;
  }
  return JSON.stringify(value).length <= LIMITS.toolArgsMax;
}

/**
 * Tool arguments: a bounded JSON object (`isToolArgs`). Generic on purpose: each built-in tool's own args schema
 * (SPEC §6.4: `get_top_processes(by, limit ≤ 10)`, `remember_fact(text)`) lives with the tool in main (M2-13), which
 * validates the args again before running it.
 */
const toolArgs = z.custom<Readonly<Record<string, JsonValue>>>(isToolArgs, { message: 'tool args out of bounds' });

/**
 * An API key: printable ASCII without spaces (it goes into an HTTP header), bounded. The one key schema: the port's
 * `turn{key}` and the settings IPC `ai:set-key` (which trims the pasted key first, plan M2-17) both use it.
 */
export const apiKeySchema = z
  .string()
  .regex(/^[\x21-\x7e]+$/)
  .max(LIMITS.keyMax);

/**
 * The slice of the WHATWG `URL` global used below. It exists in every runtime that loads shared (Node main and worker,
 * Chromium renderers), but the core project typechecks shared with lib ES2023 and no DOM / Node types.
 */
declare const URL: new (input: string) => {
  readonly origin: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
};
type URL = InstanceType<typeof URL>;

/** Hosts plain `http:` may reach: loopback only (the WHATWG URL parser lowercases and normalizes them). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** A parsed base URL, or undefined when it does not parse, is not http(s) or carries credentials. */
function baseUrlOf(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined;
}

const isLoopbackUrl = (raw: string): boolean => {
  const url = baseUrlOf(raw);
  return url !== undefined && LOOPBACK_HOSTS.has(url.hostname);
};

const isPlainHttp = (raw: string): boolean => baseUrlOf(raw)?.protocol === 'http:';

/**
 * Where a base URL sends data: its origin (scheme + host + port; the URL parser lowercases the host, IDN → punycode,
 * drops the default port, keeps a trailing dot or `_`), or undefined when it is not a valid base URL (`baseUrlSchema`).
 * The one destination value: the disclosure ack (`settings.json` `ai.disclosureAck`) and the custom endpoint's key
 * (`storage/secrets.ts`) are bound to it and compared with `===` only (M2-10/11 review).
 */
export function destinationOf(raw: string): string | undefined {
  if (!baseUrlSchema.safeParse(raw).success) return undefined;
  return baseUrlOf(raw)?.origin;
}

/** A loopback destination (the same `LOOPBACK_HOSTS`): data stays on this machine, so it needs no disclosure ack. */
export const isLoopbackDestination = (raw: string): boolean => isLoopbackUrl(raw);

/**
 * `https:` to any host, or `http:` to loopback only; never credentials in the URL. Also the stored endpoint
 * (`settings.json` `ai.baseUrl`, `storage/settings.ts`).
 */
export const baseUrlSchema = z
  .string()
  .max(LIMITS.baseUrlMax)
  .refine(
    (raw) => {
      const url = baseUrlOf(raw);
      return url !== undefined && (url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname));
    },
    { message: 'base URL must be https, or http to loopback, without credentials' },
  );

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
 * endpoint); a local preset has none and needs a loopback base URL; a custom endpoint needs a base URL (`https:`, or
 * `http:` to loopback), its key is optional and never sent over plain `http:` (a loopback server needs none). M2-14 checks the base URL again where the provider is built.
 */
const turn = z
  .object({
    type: z.literal('turn'),
    id,
    preset: z.enum(PRESET_IDS),
    modelId: z.string().min(1).max(LIMITS.modelIdMax),
    baseUrl: baseUrlSchema.optional(),
    key: apiKeySchema.optional(),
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
    taint: z.array(taintSourceSchema).max(LIMITS.taintMax),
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
          return t.key === undefined && t.baseUrl !== undefined && isLoopbackUrl(t.baseUrl);
        case 'custom':
          return t.baseUrl !== undefined && !(t.key !== undefined && isPlainHttp(t.baseUrl));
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

/** `schema`'s parse of `raw`, or undefined; never throws (a hostile getter or a stack overflow is a refusal). */
function parseOrUndefined<T>(schema: z.ZodType<T>, raw: unknown): T | undefined {
  try {
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** A worker message, or undefined when it is outside the contract. Never throws. */
export function parseWorkerToMain(raw: unknown): WorkerToMain | undefined {
  return parseOrUndefined(workerToMain, raw);
}

/** A main message (checked in the worker), or undefined when it is outside the contract. Never throws. */
export function parseMainToWorker(raw: unknown): MainToWorker | undefined {
  return parseOrUndefined(mainToWorker, raw);
}
