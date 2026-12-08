// AI worker port contract (ADR 017 §2, plan M2 Design → Shared): every message between main and the `ai-worker`
// utility process is a zod contract, validated on both sides (worker messages are untrusted for main). Every object is
// strict (an unknown field is refused) and every string, array and number is bounded (`AI_WORKER_LIMITS`).
// - main → worker: `turn` (carries the API key for that turn only: the worker keeps none after it ends,
//   `main/ai/worker.ts`), `abort{id}`, `tool-result{id, callId, ok, text}` (M-MCP may add `taint`), `probe` (`ai:test`,
//   M2-18: one free request, with the key for that probe only), and
//   `perf-load` — the measurement path of `pnpm perf --ai-load` (M2-20), sent only under the production switch
//   `--perf-ai-load` that nothing in the product sets (`ai-host/worker-process.ts`).
// - worker → main: `ready`, `perf-loaded`, `error{code}` (the worker itself failed), and per turn `emotion`, `delta`,
//   `step-start{step}` (posted from `prepareStep` before the step is sent: main charges a started step that never
//   reports its `usage`, M2-18 review), `tool-call{step, name, args}` (AI SDK step index, D-43; args per tool,
//   `tools.ts`), `usage`, then exactly one end: `done{reply}` or
//   `stopped{code: TurnFailure | 'aborted', retryAfterS?}` (`retryAfterS` only on `busy`, M2-18); `probe-result{id,
//   code}` answers a `probe`. Codes only, never SDK text (it can echo a key, a base URL or a header).
// Shared must not import core values: the taint schema mirrors `core/tools/policy.ts` `TaintSource` (checked by type).
import { z } from 'zod';
import { CHAT_EMOTIONS } from '../content/ai-actions.ts';
import { SAY_MAX, TURN_FAILURES, TURN_TOOLS, type TurnToolId } from '../content/ai.ts';
import { PRESET_IDS, PROVIDER_PRESETS, type PresetId } from '../content/providers.ts';
import type { TaintSource } from '../core/tools/policy.ts';
import type { TokenUsage } from './cost.ts';
import { AI_WORKER_LIMITS as LIMITS } from './limits.ts';
import { safeReplySchema } from './reply.ts';
import { TURN_TOOL_ARGS } from './tools.ts';

const ms = z.number().min(0).max(LIMITS.msMax);

/** What a `probe` (`ai:test`) found: the provider answered, or the failure it met. */
export const PROBE_CODES = ['ok', ...TURN_FAILURES] as const;
export type ProbeCode = (typeof PROBE_CODES)[number];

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
  readonly search: string;
  readonly hash: string;
};
type URL = InstanceType<typeof URL>;

/** Hosts plain `http:` may reach: loopback only (the WHATWG URL parser lowercases and normalizes them). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * A parsed base URL, or undefined when it does not parse, is not http(s), carries credentials, or has a query or a
 * fragment (M2-17 review: `?api-key=…` would put a secret in a stored, shown, logged value; the SDKs append paths to
 * the base URL, so a query would also land in the middle of every request URL). A bare `?` / `#` counts too.
 */
function baseUrlOf(raw: string): URL | undefined {
  if (raw.includes('?') || raw.includes('#')) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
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
    { message: 'base URL must be https, or http to loopback, without credentials, query or fragment' },
  );

/**
 * A destination exactly as `destinationOf` gives it (an origin: no path, lowercase host, punycode, no default port):
 * the stored disclosure ack (`settings.json` `ai.disclosureAck`) and the chat's `chat:state` / `chat:privacy-ack`.
 */
export const destinationSchema = baseUrlSchema.refine((value) => destinationOf(value) === value, {
  message: 'not an origin as destinationOf gives it',
});

/** One tool's `tool-call` message: its name and its own args schema (`TURN_TOOL_ARGS`). */
const toolCall = <T extends TurnToolId>(name: T) =>
  z
    .object({
      type: z.literal('tool-call'),
      id,
      callId: id,
      step,
      name: z.literal(name),
      args: TURN_TOOL_ARGS[name],
    })
    .strict();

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
  /** A step is about to be sent (`prepareStep`): main charges its estimated input if no `usage{step}` follows. */
  z.object({ type: z.literal('step-start'), id, step }).strict(),
  /** The next piece of `say`. */
  z.object({ type: z.literal('delta'), id, text: z.string().min(1).max(SAY_MAX) }).strict(),
  /**
   * A tool call to run in main (an M2 built-in or a dev tool, M4-15); main answers with `tool-result{callId}`. `args`
   * must match the tool's own schema (`TURN_TOOL_ARGS`, strict and bounded); main parses them again before running
   * the tool.
   */
  z.discriminatedUnion('name', [
    toolCall('get_system_summary'),
    toolCall('get_top_processes'),
    toolCall('get_disk_usage'),
    toolCall('get_network_status'),
    toolCall('remember_fact'),
    toolCall('get_dev_status'),
    toolCall('get_ci_failure'),
    toolCall('draft_handoff'),
  ]),
  /** One step's tokens (main counts the budget and the cost from these). */
  z.object({ type: z.literal('usage'), id, step, usage }).strict(),
  z.object({ type: z.literal('done'), id, reply: safeReplySchema }).strict(),
  /** The turn ended without an answer; a `busy` end may carry the provider's `retry-after` (whole seconds). */
  z
    .object({
      type: z.literal('stopped'),
      id,
      code: z.enum(TURN_END_CODES),
      retryAfterS: z.int().min(1).max(LIMITS.retryAfterMaxS).optional(),
    })
    .strict()
    .refine((m) => m.retryAfterS === undefined || m.code === 'busy', { message: 'retry-after only when busy' }),
  /** A `probe` answered: `ok`, or the failure it met. */
  z.object({ type: z.literal('probe-result'), id, code: z.enum(PROBE_CODES) }).strict(),
]);

const presetKind = (preset: PresetId): 'cloud' | 'local' | 'custom' => PROVIDER_PRESETS[preset].kind;

/** The preset's key / base URL rule, shared by `turn` and `probe` (see `turn`). */
function keyAndUrlFit(t: {
  readonly preset: PresetId;
  readonly baseUrl?: string | undefined;
  readonly key?: string | undefined;
}): boolean {
  switch (presetKind(t.preset)) {
    case 'cloud':
      return t.key !== undefined && t.baseUrl === undefined;
    case 'local':
      return t.key === undefined && t.baseUrl !== undefined && isLoopbackUrl(t.baseUrl);
    case 'custom':
      return t.baseUrl !== undefined && !(t.key !== undefined && isPlainHttp(t.baseUrl));
  }
}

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
    /** Tools offered at step 0 (`planTurn` `tools`: built-ins + the dev tools on); the worker narrows them per step. */
    tools: z
      .array(z.enum(TURN_TOOLS))
      .max(TURN_TOOLS.length)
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
  .refine(keyAndUrlFit, { message: 'key / base URL do not match the preset' });

/**
 * `ai:test` (M2-18): one free request that checks the endpoint, the key and the model (`main/ai/providers.ts`
 * `probeProvider`), never a completion. The key rule is the turn's; the worker keeps no key after the probe ends.
 */
const probe = z
  .object({
    type: z.literal('probe'),
    id,
    preset: z.enum(PRESET_IDS),
    modelId: z.string().min(1).max(LIMITS.modelIdMax),
    baseUrl: baseUrlSchema.optional(),
    key: apiKeySchema.optional(),
  })
  .strict()
  .refine(keyAndUrlFit, { message: 'key / base URL do not match the preset' });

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
  probe,
]);

export type WorkerToMain = z.infer<typeof workerToMain>;
export type MainToWorker = z.infer<typeof mainToWorker>;
export type TurnMessage = z.infer<typeof turn>;
export type ProbeMessage = z.infer<typeof probe>;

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

/**
 * What the disclosure text the user acknowledged named (M4-15 ai review), stored beside the destination
 * (`settings.json` `ai.disclosureSet`): `v2` = messages, history, memory facts and the copied text
 * (`chat.disclosure.body`); `v2-dev` = that plus the dev companion's data (`chat.disclosure.dev`: CI log tail,
 * workflow / job / step names, branch, dirty count, the last Claude Code event kind), shown while any dev feature
 * (hooks, MCP, CI) is on. A change of either text adds new ids here and drops the old ones: an older ack then fails the
 * settings schema, reads as null and the disclosure is asked again.
 */
export const DISCLOSURE_SETS = ['v2', 'v2-dev'] as const;
export type DisclosureSet = (typeof DISCLOSURE_SETS)[number];

/** The set a disclosure names now: with the dev line while any dev feature is on. */
export const disclosureSetOf = (devOn: boolean): DisclosureSet => (devOn ? 'v2-dev' : 'v2');

/** Does an acknowledged set cover the one needed now (the dev set covers the plain one)? */
export const disclosureCovers = (acked: DisclosureSet | null, needed: DisclosureSet): boolean =>
  acked === needed || acked === 'v2-dev';
