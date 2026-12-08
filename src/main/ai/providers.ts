// Provider model instances for one turn (M2-14; ADR 003 + addendum, ADR 017), in the `ai-worker` utility process.
// - Instances only: a string model id would resolve through the Vercel gateway (`requireInstance`; the worker entry also
//   installs a refusing default provider, `install-guard.ts`).
// - Built per turn from the turn's preset, model, base URL and key; nothing is cached at module level, so a key lives
//   only as long as the instance the turn holds (M2-08/09 review). Every SDK setting is explicit, so no provider reads
//   its env fallback (`ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`).
// - The base URL is checked again here (`baseUrlSchema` + the preset's kind), whatever the port contract already did.
// - Every request goes through `noRedirectFetch`: same origin as the destination only, `redirect: 'error'`.
// - A strict middleware on every model (`callGuard`): only what the preset chose reaches the wire — sampling settings,
//   `reasoning` and caller headers dropped, output capped at `STEP_OUTPUT_TOKENS_MAX`, provider options replaced by the
//   preset's, tools reduced to the turn's own function tools (name, description, schema), prompt parts limited to
//   text / tool-call / tool-result / reasoning, prompt-level provider options limited to `anthropic.cacheControl`
//   (plus the provider's own echoed thinking metadata). Anything else is refused before a request (`PixmatesRefusal`).
// - Ollama (M2-14 review): the `[emotion]` tag by default, native structured output only for `nativeModels`; the
//   `ai-sdk-ollama` retry layers off (`reliableObjectGeneration` / `reliableToolCalling`: one request per step, the
//   turn's own budget and timeout hold) and `think` from content. The worker uses plain `ai` `streamText`, not the
//   `ai-sdk-ollama` wrappers; an empty final step degrades via `toSafeReply` (eval case in M2-26).
// - Failures are codes only (`failureOfStatus` / `failureOfError`): an SDK message or body never leaves the worker.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, RetryError, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai';
import { createOllama } from 'ai-sdk-ollama';
import { z } from 'zod';
import {
  ERROR_BODY_SCAN_MAX,
  PROBE_TAGS_MAX_BYTES,
  PROBE_TIMEOUT_MS,
  STEP_OUTPUT_TOKENS_MAX,
  type TurnFailure,
  type TurnToolId,
} from '../../content/ai.ts';
import {
  PROVIDER_PRESETS,
  modelKeys,
  structuredMode,
  type AnthropicOptions,
  type LocalPreset,
  type OllamaThink,
  type PresetId,
} from '../../content/providers.ts';
import { apiKeySchema, baseUrlSchema, destinationOf, isLoopbackDestination } from '../../shared/ai-worker.ts';
import { AI_WORKER_LIMITS } from '../../shared/limits.ts';

// Moved to content (M2-18: main picks the reply mode for the prompt without loading this module); re-exported here.
export { structuredMode };

/** A provider model instance (the `LanguageModel` union minus its string form). */
export type ModelInstance = Exclude<LanguageModel, string>;

/** What a provider is built from: the turn's own fields (the key comes separately, `TurnRun.takeKey`). */
export interface ProviderRequest {
  readonly preset: PresetId;
  readonly modelId: string;
  readonly baseUrl?: string | undefined;
  /** The tools offered this turn (built-ins + dev tools); a call may carry only these (fewer after `prepareStep`). */
  readonly tools: readonly TurnToolId[];
}

export type BuiltModel =
  | { readonly ok: true; readonly model: ModelInstance; readonly structured: 'native' | 'tag' }
  | { readonly ok: false; readonly code: 'provider' };

export interface ProviderDeps {
  /** The network; tests pass a recorder. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * The eval seam (`tools/eval.ts`, M2-25): gets the preset's SDK model and returns the model the call guard wraps — a
   * scripted mock, or the same model behind a recorder. Default: the SDK model.
   * WARNING: a model returned here that is not the one it was given (or a wrapper of it) bypasses `noRedirectFetch`
   * and the preset's destination entirely — only the call guard still applies. Never pass it from production code
   * (the worker entry does not); it exists for the offline eval harness.
   */
  readonly inner?: (model: ModelInstance) => ModelInstance;
  /**
   * Eval only (`pnpm eval --structured`, M2-25 review): the Ollama native allow-list for this build instead of the
   * content's `nativeModels` (a live run tries a model in native mode before it goes into content). Production never
   * passes it.
   */
  readonly nativeModels?: readonly string[];
  /** Eval only (`pnpm eval --no-cache`, M2-27): overrides the cloud preset's `cache`. Production never passes it. */
  readonly cache?: boolean;
}

/**
 * A request Pixmates itself refused (another origin, a tool or prompt part the turn did not choose, a string model id).
 * Tagged so `failureOfError` maps it to `provider`, never to `offline` / `local-down`.
 */
export class PixmatesRefusal extends Error {
  override readonly name = 'PixmatesRefusal';
}

/** Anthropic's API path under its origin, and the version header the probe sends (the SDK sends the same). */
const ANTHROPIC_API_PATH = '/v1';
const ANTHROPIC_VERSION = '2023-06-01';
/** The provider name the OpenAI-compatible package puts on its models. */
const CUSTOM_PROVIDER_NAME = 'openai-compatible';

/** The SDK's per-call options as a middleware sees them. */
type CallOptions = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params'];
type CallProviderOptions = NonNullable<CallOptions['providerOptions']>;

/** Refuses a string model id (it would go through the Vercel gateway); passes an instance through. */
export function requireInstance(model: LanguageModel): ModelInstance {
  if (typeof model === 'string') {
    // The id is not echoed: it is not needed to debug this.
    throw new PixmatesRefusal('Pixmates: string model ids are refused; pass a provider model instance');
  }
  return model;
}

/**
 * A `fetch` that sends only to `origin` and never follows a redirect (`redirect: 'error'`, whatever the caller set).
 * A request to any other origin is refused before it is sent.
 */
export function noRedirectFetch(origin: string, base: typeof fetch): typeof fetch {
  return (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let target: string;
    try {
      target = new URL(raw).origin;
    } catch {
      return Promise.reject(new PixmatesRefusal('Pixmates: request to an unparsable URL refused'));
    }
    if (target !== origin) return Promise.reject(new PixmatesRefusal('Pixmates: request to another origin refused'));
    return base(input, { ...init, redirect: 'error' });
  };
}

/** The `providerOptions.anthropic` of a preset: its effort, adaptive thinking (F9), prompt caching where it says. */
export function anthropicProviderOptions(options: AnthropicOptions) {
  return {
    effort: options.effort,
    thinking: { type: 'adaptive' as const },
    // Top-level automatic caching: Anthropic puts the breakpoint at the end of the prompt. A later request reuses it
    // only for a byte-identical prefix within 5 min — the turn's next step, and the next turn only while the history
    // before the new message is unchanged; below the model's minimum cacheable length nothing is cached (the SDK docs
    // list 4096 tokens for the 4.5 models; 5.5 unverified, M2-27). See `AnthropicOptions.cache` for the prompt layout.
    ...(options.cache ? { cacheControl: { type: 'ephemeral' as const } } : {}),
  };
}

/** Ollama's `think` for a model: its exact-id entry, else its family's, else the default. */
export function ollamaThink(modelId: string, think: LocalPreset['think'] = PROVIDER_PRESETS.ollama.think): OllamaThink {
  const [id, family] = modelKeys(modelId);
  const models = new Map(Object.entries(think.models));
  return models.get(id) ?? models.get(family) ?? think.default;
}

/** Where a valid request sends data, or undefined when the preset / model / base URL / key do not fit together. */
type Target =
  | {
      readonly kind: 'cloud';
      readonly origin: string;
      readonly modelId: string;
      readonly key: string;
      readonly options: AnthropicOptions;
    }
  | { readonly kind: 'local'; readonly origin: string; readonly baseUrl: string }
  | { readonly kind: 'custom'; readonly origin: string; readonly baseUrl: string; readonly key: string | undefined };

function targetOf(request: Omit<ProviderRequest, 'tools'>, key: string | undefined): Target | undefined {
  if (key !== undefined && !apiKeySchema.safeParse(key).success) return undefined;
  const preset = PROVIDER_PRESETS[request.preset];
  if (preset.kind === 'cloud') {
    if (key === undefined || request.baseUrl !== undefined || request.modelId !== preset.modelId) return undefined;
    return { kind: 'cloud', origin: preset.destination, modelId: preset.modelId, key, options: preset.options };
  }
  const baseUrl = request.baseUrl;
  if (baseUrl === undefined || !baseUrlSchema.safeParse(baseUrl).success) return undefined;
  const origin = destinationOf(baseUrl);
  if (origin === undefined) return undefined;
  if (preset.kind === 'local') {
    return key === undefined && isLoopbackDestination(baseUrl) ? { kind: 'local', origin, baseUrl } : undefined;
  }
  // A key never travels over plain http (a loopback server needs none).
  if (key !== undefined && !origin.startsWith('https:')) return undefined;
  return { kind: 'custom', origin, baseUrl, key };
}

type CallMessage = CallOptions['prompt'][number];
type CallPart = Exclude<CallMessage['content'], string>[number];

/** The prompt parts a turn uses: its text, the tool loop, and the provider's own reasoning (thinking) round-trip. */
const ALLOWED_PARTS: ReadonlySet<string> = new Set(['text', 'tool-call', 'tool-result', 'reasoning']);
/** Tool-result outputs that are plain data (no media, no provider-specific `content` items). */
const ALLOWED_TOOL_OUTPUTS: ReadonlySet<string> = new Set([
  'text',
  'json',
  'error-text',
  'error-json',
  'execution-denied',
]);
/**
 * Prompt-level provider options a message or part may carry: `anthropic.cacheControl` (`{type: 'ephemeral'}` only,
 * the M2-16 system breakpoint), plus the metadata Anthropic itself returns and the SDK echoes back on the next step
 * (a thinking block's `signature` / `redactedData`, a tool call's `caller`) — without them a multi-step turn with
 * adaptive thinking is refused by the API. Nothing else: no other namespace, no feature switches.
 */
const ECHOED_KEYS: Readonly<Partial<Record<string, ReadonlySet<string>>>> = {
  reasoning: new Set(['signature', 'redactedData']),
  'tool-call': new Set(['caller']),
};

function isEphemeral(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 1 &&
    (value as { type?: unknown }).type === 'ephemeral'
  );
}

/** Whether a message's or part's provider options stay inside the allow-list above. */
function allowedProviderOptions(options: CallMessage['providerOptions'], partType?: string): boolean {
  if (options === undefined) return true;
  const echoed = partType === undefined ? undefined : ECHOED_KEYS[partType];
  return Object.entries(options).every(
    ([namespace, values]) =>
      namespace === 'anthropic' &&
      Object.entries(values).every(([key, value]) =>
        key === 'cacheControl' ? isEphemeral(value) : echoed?.has(key) === true,
      ),
  );
}

function allowedPart(part: CallPart): boolean {
  if (!ALLOWED_PARTS.has(part.type) || !allowedProviderOptions(part.providerOptions, part.type)) return false;
  return part.type !== 'tool-result' || ALLOWED_TOOL_OUTPUTS.has(part.output.type);
}

function allowedPrompt(prompt: CallOptions['prompt']): boolean {
  return prompt.every(
    (message) =>
      allowedProviderOptions(message.providerOptions) &&
      (typeof message.content === 'string' || message.content.every(allowedPart)),
  );
}

/**
 * The per-call guard (strict, M2-14 review): only the turn's function tools as name + description + schema; only the
 * allowed prompt parts and options; no caller headers, sampling settings or `reasoning`; output capped at
 * `STEP_OUTPUT_TOKENS_MAX`; the preset's own provider options. A refusal is a `PixmatesRefusal`, before any request.
 */
function callGuard(allowedTools: readonly string[], providerOptions: CallProviderOptions | undefined) {
  const allowed = new Set(allowedTools);
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    transformParams: ({ params }) => {
      const tools: NonNullable<CallOptions['tools']> = [];
      for (const t of params.tools ?? []) {
        if (t.type !== 'function' || !allowed.has(t.name)) {
          return Promise.reject(new PixmatesRefusal('Pixmates: a tool outside this turn’s built-in tools was refused'));
        }
        // Per-tool provider options, input examples and `strict` are dropped: the declaration is ours alone.
        tools.push({
          type: 'function',
          name: t.name,
          ...(t.description === undefined ? {} : { description: t.description }),
          inputSchema: t.inputSchema,
        });
      }
      if (!allowedPrompt(params.prompt)) {
        return Promise.reject(new PixmatesRefusal('Pixmates: a prompt part or option outside the turn was refused'));
      }
      // The caller's provider options are replaced, never merged: the preset alone decides them.
      const next: CallOptions = { ...params };
      delete next.providerOptions;
      if (providerOptions !== undefined) next.providerOptions = providerOptions;
      if (params.tools !== undefined) next.tools = tools;
      // Caller headers could switch on provider betas or redirect billing; the provider sets its own.
      delete next.headers;
      // Sampling is the provider default (Anthropic refuses it with thinking on). `reasoning` is dropped because it
      // would override Ollama's per-model `think` (`ai-sdk-ollama` maps it onto `think`); Anthropic's effort comes from
      // the preset's provider options either way.
      delete next.temperature;
      delete next.topP;
      delete next.topK;
      delete next.reasoning;
      next.maxOutputTokens = Math.min(params.maxOutputTokens ?? STEP_OUTPUT_TOKENS_MAX, STEP_OUTPUT_TOKENS_MAX);
      return Promise.resolve(next);
    },
  };
  return middleware;
}

/** The model instance for one turn, or `provider` when the request does not fit its preset (nothing is sent then). */
export function buildModel(request: ProviderRequest, key: string | undefined, deps: ProviderDeps = {}): BuiltModel {
  const target = targetOf(request, key);
  if (target === undefined) return { ok: false, code: 'provider' };
  const send = noRedirectFetch(target.origin, deps.fetch ?? globalThis.fetch);
  let model: ModelInstance;
  let providerOptions: CallProviderOptions | undefined;
  switch (target.kind) {
    case 'cloud':
      model = createAnthropic({
        apiKey: target.key,
        baseURL: `${target.origin}${ANTHROPIC_API_PATH}`,
        fetch: send,
      })(target.modelId);
      providerOptions = {
        anthropic: anthropicProviderOptions(
          deps.cache === undefined ? target.options : { ...target.options, cache: deps.cache },
        ),
      };
      break;
    case 'local':
      // Explicit: one request per step (the package's retry layers would re-send inside the turn's budget and timeout),
      // `think` from content (a per-call `reasoning` is dropped by the middleware).
      model = createOllama({ baseURL: target.baseUrl, fetch: send })(request.modelId, {
        reliableObjectGeneration: false,
        reliableToolCalling: false,
        think: ollamaThink(request.modelId),
      });
      break;
    case 'custom':
      model = createOpenAICompatible({
        name: CUSTOM_PROVIDER_NAME,
        baseURL: target.baseUrl,
        ...(target.key === undefined ? {} : { apiKey: target.key }),
        // Usage in streamed replies: the budget and the cost meter count it.
        includeUsage: true,
        fetch: send,
      })(request.modelId);
      break;
  }
  return {
    ok: true,
    model: wrapLanguageModel({
      model: deps.inner === undefined ? model : deps.inner(model),
      middleware: callGuard(request.tools, providerOptions),
    }),
    structured: structuredMode(request.preset, request.modelId, deps.nativeModels),
  };
}

/** Where a failed request went: a cloud preset (its model id is pinned), and a loopback destination. */
export interface FailureContext {
  readonly cloud: boolean;
  readonly local: boolean;
}

/** Billing / credit markers in an error body (Anthropic `billing_error`, «credit balance», OpenAI `insufficient_quota`). */
const BILLING_MARKER = /billing|credit|insufficient_quota|payment/i;

/** Whether an error body says billing / credit; only its error type / code / message are looked at, size-capped. */
function mentionsBilling(body: string | undefined): boolean {
  if (body === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(0, ERROR_BODY_SCAN_MAX));
  } catch {
    return false;
  }
  const error = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
  if (typeof error !== 'object' || error === null) return false;
  const { type, code, message } = error as {
    type?: unknown;
    code?: unknown;
    message?: unknown;
  };
  return [type, code, message].some((field) => typeof field === 'string' && BILLING_MARKER.test(field));
}

/**
 * An HTTP status that is not a success → the turn failure it means (codes only; the body is scanned for a billing
 * marker, never forwarded). 401 / 402 / 403, and a 400 or 429 about billing / credit → `auth` (the `authError` lines
 * say «key or billing»); 404 → `model-unavailable` on a cloud preset (its pinned model is gone), else `provider`;
 * 408 / 504 → `timeout`; 429 / 503 / 529 → `busy`; anything else → `provider`.
 */
export function failureOfStatus(
  status: number,
  where: { readonly cloud: boolean; readonly body?: string | undefined },
): TurnFailure {
  switch (status) {
    case 401:
    case 402:
    case 403:
      return 'auth';
    case 400:
      return mentionsBilling(where.body) ? 'auth' : 'provider';
    case 404:
      return where.cloud ? 'model-unavailable' : 'provider';
    case 408:
    case 504:
      return 'timeout';
    case 429:
      // An OpenAI-style `insufficient_quota` 429 is billing, not a rate limit: waiting will not help.
      return mentionsBilling(where.body) ? 'auth' : 'busy';
    case 503:
    case 529:
      return 'busy';
    default:
      return 'provider';
  }
}

/**
 * Whether a failed fetch was caused by a refused redirect (`redirect: 'error'`: undici's «unexpected redirect»), as the
 * raw `TypeError` or wrapped by the SDK into a status-less `APICallError` (same `cause`).
 */
function isRedirectRefusal(error: Error): boolean {
  const cause: unknown = error.cause;
  return cause instanceof Error && /redirect/i.test(cause.message);
}

/**
 * A request that threw → the failure: an HTTP error by its status (`APICallError`; a `RetryError` by its last error),
 * an abort / timeout → `timeout`, a failed connection — a fetch `TypeError` (not a refused redirect) or an
 * `APICallError` without a status — → the network (a loopback server down vs. offline), anything else (a Pixmates
 * refusal, another AI SDK error, a string error part, a `RangeError`, …) → `provider`. Never puts an error's text into
 * the result.
 */
export function failureOfError(error: unknown, where: FailureContext, signal?: AbortSignal): TurnFailure {
  if (RetryError.isInstance(error)) return failureOfError(error.lastError, where, signal);
  if (APICallError.isInstance(error) && error.statusCode !== undefined) {
    return failureOfStatus(error.statusCode, {
      cloud: where.cloud,
      body: error.responseBody,
    });
  }
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (signal?.aborted === true || name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  const network = (APICallError.isInstance(error) || error instanceof TypeError) && !isRedirectRefusal(error);
  if (!network) return 'provider';
  return where.local ? 'local-down' : 'offline';
}

/** A `retry-after` header in whole seconds: digits only (an HTTP date is ignored). */
const RETRY_AFTER_SECONDS = /^\d{1,6}$/;

/**
 * The provider's `retry-after` of a failed request, in whole seconds within 1…`AI_WORKER_LIMITS.retryAfterMaxS`, or
 * undefined (no header, an HTTP date, out of bounds: dropped, never clamped). A `RetryError` reads its last error. The
 * caller passes it on only for a `busy` end (M2-14 review: the bubble shows the wait, nothing resends).
 */
export function retryAfterOf(error: unknown): number | undefined {
  if (RetryError.isInstance(error)) return retryAfterOf(error.lastError);
  if (!APICallError.isInstance(error)) return undefined;
  const header = Object.entries(error.responseHeaders ?? {}).find(([name]) => name.toLowerCase() === 'retry-after');
  const value = header?.[1]?.trim();
  if (value === undefined || !RETRY_AFTER_SECONDS.test(value)) return undefined;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= AI_WORKER_LIMITS.retryAfterMaxS ? seconds : undefined;
}

export type ProbeResult = { readonly ok: true } | { readonly ok: false; readonly code: TurnFailure };

/** Ollama's `/api/tags` as far as the probe reads it: the installed model names. */
const ollamaTagsSchema = z.object({
  models: z.array(z.object({ name: z.string(), model: z.string().optional() })),
});

/** The response body as text, or undefined when it is longer than `maxBytes` (the rest is never read). */
async function readCapped(response: Response, maxBytes: number): Promise<string | undefined> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Whether `modelId` is in Ollama's installed list (a bare name means its `:latest` tag); undefined: unreadable list. */
async function ollamaHasModel(response: Response, modelId: string): Promise<boolean | undefined> {
  const text = await readCapped(response, PROBE_TAGS_MAX_BYTES);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = ollamaTagsSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const id = modelId.toLowerCase();
  const wanted = id.includes(':') ? [id] : [id, `${id}:latest`];
  return parsed.data.models.some(
    (m) => wanted.includes(m.name.toLowerCase()) || wanted.includes((m.model ?? '').toLowerCase()),
  );
}

/**
 * `ai:test` (plan M2 Design → IPC): one free request that checks the endpoint, the key and the model, never a
 * completion, with its own timeout (`PROBE_TIMEOUT_MS`) on top of the caller's signal:
 * - Anthropic: `GET /v1/models/{modelId}` (404 → `model-unavailable`; the body is not read);
 * - Ollama: `/api/tags` (loopback only, at most `PROBE_TAGS_MAX_BYTES` read); the model must be installed, else
 *   `local-down` (the `localDown` line: «start Ollama or pull the model»); an unreadable list → `provider`;
 * - OpenAI-compatible: `GET <base>/models` (the body is not read).
 */
export async function probeProvider(
  request: Omit<ProviderRequest, 'tools'>,
  key: string | undefined,
  deps: ProviderDeps & {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  } = {},
): Promise<ProbeResult> {
  const target = targetOf(request, key);
  if (target === undefined) return { ok: false, code: 'provider' };
  const send = noRedirectFetch(target.origin, deps.fetch ?? globalThis.fetch);
  let url: string;
  const headers: Record<string, string> = {};
  switch (target.kind) {
    case 'cloud':
      url = `${target.origin}${ANTHROPIC_API_PATH}/models/${encodeURIComponent(target.modelId)}`;
      headers['x-api-key'] = target.key;
      headers['anthropic-version'] = ANTHROPIC_VERSION;
      break;
    case 'local':
      url = `${target.baseUrl.replace(/\/+$/, '')}/api/tags`;
      break;
    case 'custom':
      url = `${target.baseUrl.replace(/\/+$/, '')}/models`;
      if (target.key !== undefined) headers.authorization = `Bearer ${target.key}`;
      break;
  }
  const where: FailureContext = {
    cloud: target.kind === 'cloud',
    local: isLoopbackDestination(target.origin),
  };
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS);
  const signal = deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout]);
  try {
    const response = await send(url, { method: 'GET', headers, signal });
    if (!response.ok || target.kind !== 'local') {
      await response.body?.cancel();
      return response.ok ? { ok: true } : { ok: false, code: failureOfStatus(response.status, where) };
    }
    const installed = await ollamaHasModel(response, request.modelId);
    if (installed === undefined) return { ok: false, code: 'provider' };
    return installed ? { ok: true } : { ok: false, code: 'local-down' };
  } catch (error) {
    return { ok: false, code: failureOfError(error, where, signal) };
  }
}
