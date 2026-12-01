// `--perf-ai-load` (M2-02, ADR 017): the worker builds one model instance per provider package, so `pnpm perf
// --ai-load` measures the AI-loaded memory without a chat and without a request. Every setting is explicit (no
// provider reads its env fallback) and dummy: a loopback discard port, a placeholder key, and a `fetch` that refuses,
// so even a stray request could not leave the machine. Model instances only, never string ids (ADR 003 addendum).
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { createOllama } from 'ai-sdk-ollama';

/** Dummy settings: nothing here is a real endpoint, key or model. Port 9 = discard. */
const PERF_LOAD = {
  modelId: 'perf-load',
  apiKey: 'perf-load-no-key',
  baseURL: 'http://127.0.0.1:9/v1',
  ollamaURL: 'http://127.0.0.1:9',
  name: 'perf-load',
} as const;

/** A provider model instance (the `LanguageModel` union minus its string form). */
export type ModelInstance = Exclude<LanguageModel, string>;

/** A `fetch` that never sends: perf-load builds models and makes no request. */
export const refuseFetch: typeof fetch = () => Promise.reject(new Error('perf-load makes no request'));

/** One model instance per provider package (Anthropic, OpenAI-compatible, Ollama), built with no network. */
export function buildPerfModels(fetchFn: typeof fetch = refuseFetch): ModelInstance[] {
  const anthropic = createAnthropic({ apiKey: PERF_LOAD.apiKey, baseURL: PERF_LOAD.baseURL, fetch: fetchFn });
  const compatible = createOpenAICompatible({
    name: PERF_LOAD.name,
    apiKey: PERF_LOAD.apiKey,
    baseURL: PERF_LOAD.baseURL,
    fetch: fetchFn,
  });
  const ollama = createOllama({ baseURL: PERF_LOAD.ollamaURL, fetch: fetchFn });
  return [anthropic(PERF_LOAD.modelId), compatible(PERF_LOAD.modelId), ollama(PERF_LOAD.modelId)];
}
