// Provider model instances for one turn (M2-14; ADR 003 + addendum, ADR 017), in the `ai-worker` utility process.
// - Instances only: a string model id would resolve through the Vercel gateway (`requireInstance`; the worker entry also
//   installs a refusing default provider, `install-guard.ts`).
// - Built per turn from the turn's preset, model, base URL and key; nothing is cached at module level, so a key lives
//   only as long as the instance the turn holds (M2-08/09 review). Every SDK setting is explicit, so no provider reads
//   its env fallback (`ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`).
// - The base URL is checked again here (`baseUrlSchema` + the preset's kind), whatever the port contract already did.
// - Every request goes through `noRedirectFetch`: same origin as the destination only, `redirect: 'error'`.
// - A middleware on every model drops `temperature` / `topP` / `topK` / `reasoning`, sets the preset's own provider
//   options (Anthropic effort + adaptive thinking + prompt caching) and refuses any tool that is not one of the turn's
//   own function tools — provider-defined tools and `ai-sdk-ollama`'s `webSearch` / `webFetch` never reach a call.
// - Ollama structured mode (M2-14 decision): a per-model override (`tagModels` in content, filled from the M2-26 eval)
//   instead of a retry; a native reply that still fails to parse degrades through `toSafeReply` as tag text.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai';
import { createOllama } from 'ai-sdk-ollama';
import type { BuiltinToolId, TurnFailure } from '../../content/ai.ts';
import { PROVIDER_PRESETS, type AnthropicOptions, type PresetId } from '../../content/providers.ts';
import { apiKeySchema, baseUrlSchema, destinationOf, isLoopbackDestination } from '../../shared/ai-worker.ts';

/** A provider model instance (the `LanguageModel` union minus its string form). */
export type ModelInstance = Exclude<LanguageModel, string>;

/** What a provider is built from: the turn's own fields (the key comes separately, `TurnRun.takeKey`). */
export interface ProviderRequest {
  readonly preset: PresetId;
  readonly modelId: string;
  readonly baseUrl?: string | undefined;
  /** The built-in tools offered this turn; a call may carry only these (fewer after `prepareStep`). */
  readonly tools: readonly BuiltinToolId[];
}

export type BuiltModel =
  | { readonly ok: true; readonly model: ModelInstance; readonly structured: 'native' | 'tag' }
  | { readonly ok: false; readonly code: 'provider' };

export interface ProviderDeps {
  /** The network; tests pass a recorder. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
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
    throw new Error('Pixmates: string model ids are refused; pass a provider model instance');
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
      return Promise.reject(new Error('Pixmates: request to an unparsable URL refused'));
    }
    if (target !== origin) return Promise.reject(new Error('Pixmates: request to another origin refused'));
    return base(input, { ...init, redirect: 'error' });
  };
}

/** The `providerOptions.anthropic` of a preset: its effort, adaptive thinking (F9), prompt caching where it says. */
export function anthropicProviderOptions(options: AnthropicOptions) {
  return {
    effort: options.effort,
    thinking: { type: 'adaptive' as const },
    // Top-level `cache_control`: Anthropic places the breakpoint on the last cacheable block, so the stable prefix
    // (tools + system + persona) and the history before the new message are reused on the next step / turn.
    ...(options.cache ? { cacheControl: { type: 'ephemeral' as const } } : {}),
  };
}

/** Structured output or the `[emotion]` tag for this preset and model (`tagModels`: by exact id or family). */
export function structuredMode(
  preset: PresetId,
  modelId: string,
  tagModels: readonly string[] = PROVIDER_PRESETS.ollama.tagModels,
): 'native' | 'tag' {
  const config = PROVIDER_PRESETS[preset];
  if (config.kind !== 'local') return config.structured;
  const id = modelId.toLowerCase();
  const family = id.split(':')[0] ?? id;
  return tagModels.some((entry) => entry === id || entry === family) ? 'tag' : config.structured;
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

/** The per-call guard: no sampling settings, the preset's own provider options, only the turn's function tools. */
function callGuard(allowedTools: readonly string[], providerOptions: CallProviderOptions | undefined) {
  const allowed = new Set(allowedTools);
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    transformParams: ({ params }) => {
      for (const t of params.tools ?? []) {
        if (t.type !== 'function' || !allowed.has(t.name)) {
          return Promise.reject(new Error('Pixmates: a tool outside this turn’s built-in tools was refused'));
        }
      }
      // The caller's provider options are replaced, never merged: the preset alone decides them.
      const next: CallOptions = { ...params };
      delete next.providerOptions;
      if (providerOptions !== undefined) next.providerOptions = providerOptions;
      // Sampling is the provider default (Anthropic refuses it with thinking on); `reasoning` would override the effort.
      delete next.temperature;
      delete next.topP;
      delete next.topK;
      delete next.reasoning;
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
      providerOptions = { anthropic: anthropicProviderOptions(target.options) };
      break;
    case 'local':
      model = createOllama({ baseURL: target.baseUrl, fetch: send })(request.modelId);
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
    model: wrapLanguageModel({ model, middleware: callGuard(request.tools, providerOptions) }),
    structured: structuredMode(request.preset, request.modelId),
  };
}

/** An HTTP status that is not a success → the turn failure it means. */
export function failureOfStatus(status: number): TurnFailure {
  // 401 bad key, 402 billing, 403 revoked / not permitted.
  return status === 401 || status === 402 || status === 403 ? 'auth' : 'provider';
}

/** A request that threw → the failure: an abort / timeout, or the network (a loopback server down vs. offline). */
export function failureOfError(error: unknown, local: boolean, signal?: AbortSignal): TurnFailure {
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (signal?.aborted === true || name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  return local ? 'local-down' : 'offline';
}

export type ProbeResult = { readonly ok: true } | { readonly ok: false; readonly code: TurnFailure };

/**
 * `ai:test` (plan M2 Design → IPC): one free request that checks the endpoint and the key, never a completion —
 * Anthropic's models list, Ollama's `/api/tags`, an OpenAI-compatible `/models`. The body is never read.
 */
export async function probeProvider(
  request: Omit<ProviderRequest, 'tools'>,
  key: string | undefined,
  deps: ProviderDeps & { readonly signal?: AbortSignal } = {},
): Promise<ProbeResult> {
  const target = targetOf(request, key);
  if (target === undefined) return { ok: false, code: 'provider' };
  const send = noRedirectFetch(target.origin, deps.fetch ?? globalThis.fetch);
  let url: string;
  const headers: Record<string, string> = {};
  switch (target.kind) {
    case 'cloud':
      url = `${target.origin}${ANTHROPIC_API_PATH}/models?limit=1`;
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
  const local = isLoopbackDestination(target.origin);
  try {
    const response = await send(url, { method: 'GET', headers, ...(deps.signal ? { signal: deps.signal } : {}) });
    await response.body?.cancel();
    return response.ok ? { ok: true } : { ok: false, code: failureOfStatus(response.status) };
  } catch (error) {
    return { ok: false, code: failureOfError(error, local, deps.signal) };
  }
}
