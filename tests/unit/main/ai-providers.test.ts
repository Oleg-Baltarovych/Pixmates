// M2-14 (`main/ai/providers.ts`, ADR 003 addendum, ADR 017): provider model instances are built per turn from the turn's
// own preset, model, base URL and key. No network: every request goes to a recording `fetch` (one loopback server test
// checks the real redirect refusal). Fake keys only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { anthropic } from '@ai-sdk/anthropic';
import {
  APICallError,
  generateText,
  InvalidResponseDataError,
  NoSuchToolError,
  jsonSchema,
  Output,
  RetryError,
  tool,
  type JSONSchema7,
  type ModelMessage,
  type SystemModelMessage,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  anthropicProviderOptions,
  buildModel,
  failureOfError,
  failureOfStatus,
  noRedirectFetch,
  ollamaThink,
  PixmatesRefusal,
  probeProvider,
  requireInstance,
  structuredMode,
  type ProviderRequest,
} from '../../../src/main/ai/providers.ts';
import { PROBE_TAGS_MAX_BYTES, STEP_OUTPUT_TOKENS_MAX } from '../../../src/content/ai.ts';
import { PROVIDER_PRESETS } from '../../../src/content/providers.ts';

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

const ERROR_BODY = '{"error":{"type":"x","message":"x"}}';

/** A `fetch` that records each request and answers `status` with `body` (by default no body worth parsing). */
function recorder(status = 500, body: string = ERROR_BODY): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fake: typeof fetch = (input, init) => {
    if (init?.signal?.aborted === true) return Promise.reject(new DOMException('aborted', 'AbortError'));
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const raw = init?.body;
    sent.push({
      url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof raw === 'string' ? JSON.parse(raw) : undefined,
      redirect: init?.redirect,
    });
    return Promise.resolve(new Response(body, { status }));
  };
  return { fetch: vi.fn(fake), sent };
}

const HAIKU: ProviderRequest = { preset: 'haiku', modelId: 'claude-haiku-5-5', tools: [] };
const OPUS: ProviderRequest = { preset: 'opus', modelId: 'claude-opus-5-5', tools: [] };
const OLLAMA: ProviderRequest = { preset: 'ollama', modelId: 'qwen3:4b', baseUrl: 'http://127.0.0.1:11434', tools: [] };
const CUSTOM: ProviderRequest = {
  preset: 'openai-compatible',
  modelId: 'some-model',
  baseUrl: 'https://llm.example.com/v1',
  tools: [],
};
const KEY = 'sk-test-0001';

function built(request: ProviderRequest, key: string | undefined, fetchFn: typeof fetch) {
  const result = buildModel(request, key, { fetch: fetchFn });
  if (!result.ok) throw new Error(`expected a model, got ${result.code}`);
  return result;
}

/** One call through the AI SDK with sampling settings a caller might pass; the recorded request is what matters. */
async function callOnce(request: ProviderRequest, key: string | undefined, extra: Record<string, unknown> = {}) {
  const rec = recorder();
  const { model } = built(request, key, rec.fetch);
  await expect(
    generateText({ model, prompt: 'hi', maxRetries: 0, temperature: 0.7, topP: 0.9, topK: 40, ...extra }),
  ).rejects.toThrow();
  return rec.sent;
}

const only = <T>(items: readonly T[]): T => {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error('no item');
  return item;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('requireInstance (ADR 003 addendum: instances only)', () => {
  it('refuses a string model id', () => {
    expect(() => requireInstance('anthropic/claude-haiku-5-5')).toThrow(/string model ids are refused/);
  });

  it('passes a model instance through', () => {
    const model = anthropic('claude-haiku-5-5');
    expect(requireInstance(model)).toBe(model);
  });

  it('buildModel never returns a string id', () => {
    for (const request of [HAIKU, OPUS, OLLAMA, CUSTOM]) {
      const { model } = built(
        request,
        request.preset === 'haiku' || request.preset === 'opus' ? KEY : undefined,
        recorder().fetch,
      );
      expect(typeof model).toBe('object');
    }
  });
});

describe('buildModel: base URL and key rules (re-checked in the worker)', () => {
  it.each([
    ['cloud without a key', HAIKU, undefined],
    ['cloud with a base URL', { ...HAIKU, baseUrl: 'https://proxy.example.com/v1' }, KEY],
    ['cloud with another model id', { ...HAIKU, modelId: 'claude-opus-5-5' }, KEY],
    ['local without a base URL', { ...OLLAMA, baseUrl: undefined }, undefined],
    ['local on a LAN host', { ...OLLAMA, baseUrl: 'http://192.168.1.5:11434' }, undefined],
    ['local on https remote', { ...OLLAMA, baseUrl: 'https://ollama.example.com' }, undefined],
    ['local with a key', OLLAMA, KEY],
    ['custom without a base URL', { ...CUSTOM, baseUrl: undefined }, undefined],
    ['custom on plain http remote', { ...CUSTOM, baseUrl: 'http://llm.example.com/v1' }, undefined],
    ['custom with credentials in the URL', { ...CUSTOM, baseUrl: 'https://u:p@llm.example.com/v1' }, undefined],
    ['custom with a key over loopback http', { ...CUSTOM, baseUrl: 'http://127.0.0.1:1234/v1' }, KEY],
    ['custom on a non-http scheme', { ...CUSTOM, baseUrl: 'file:///C:/x' }, undefined],
    ['a key outside the key schema', CUSTOM, 'has space'],
  ] as const)('refuses %s', (_name, request, key) => {
    const rec = recorder();
    expect(buildModel(request, key, { fetch: rec.fetch })).toEqual({ ok: false, code: 'provider' });
    expect(rec.sent).toEqual([]);
  });

  it('accepts custom https, and plain http to loopback without a key', () => {
    expect(buildModel(CUSTOM, KEY, { fetch: recorder().fetch }).ok).toBe(true);
    expect(
      buildModel({ ...CUSTOM, baseUrl: 'http://localhost:1234/v1' }, undefined, { fetch: recorder().fetch }).ok,
    ).toBe(true);
  });
});

describe('Anthropic presets', () => {
  it.each([
    ['haiku', HAIKU],
    ['opus', OPUS],
  ] as const)(
    '%s: own endpoint, key header, effort low + adaptive thinking + cache; no sampling settings',
    async (id, request) => {
      vi.stubEnv('ANTHROPIC_BASE_URL', 'https://evil.example.com');
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-from-env');
      const sent = only(await callOnce(request, KEY));
      expect(sent.url).toBe('https://api.anthropic.com/v1/messages');
      expect(sent.method).toBe('POST');
      expect(sent.headers['x-api-key']).toBe(KEY);
      expect(sent.headers['anthropic-version']).toBe('2023-06-01');
      expect(sent.headers.authorization).toBeUndefined();
      expect(sent.redirect).toBe('error');
      expect(sent.body).toMatchObject({
        model: PROVIDER_PRESETS[id].modelId,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'low' },
        cache_control: { type: 'ephemeral' },
      });
      expect(sent.body).not.toHaveProperty('temperature');
      expect(sent.body).not.toHaveProperty('top_p');
      expect(sent.body).not.toHaveProperty('top_k');
    },
  );

  it('the preset options replace whatever the caller passes', async () => {
    const sent = only(
      await callOnce(HAIKU, KEY, {
        providerOptions: { anthropic: { effort: 'max', thinking: { type: 'disabled' }, mcpServers: [] } },
      }),
    );
    expect(sent.body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });

  it('anthropicProviderOptions: cache only where the preset says', () => {
    expect(anthropicProviderOptions({ effort: 'low', cache: true })).toEqual({
      effort: 'low',
      thinking: { type: 'adaptive' },
      cacheControl: { type: 'ephemeral' },
    });
    expect(anthropicProviderOptions({ effort: 'medium', cache: false })).toEqual({
      effort: 'medium',
      thinking: { type: 'adaptive' },
    });
  });
});

describe('keys: per turn, never kept', () => {
  it('each build uses only its own key', async () => {
    const first = only(await callOnce(HAIKU, 'sk-first'));
    const second = only(await callOnce(HAIKU, 'sk-second'));
    expect(first.headers['x-api-key']).toBe('sk-first');
    expect(second.headers['x-api-key']).toBe('sk-second');
  });

  it('a custom turn without a key sends no Authorization after a turn that had one', async () => {
    const withKey = only(await callOnce(CUSTOM, KEY));
    expect(withKey.headers.authorization).toBe(`Bearer ${KEY}`);
    const without = only(await callOnce(CUSTOM, undefined));
    expect(without.headers.authorization).toBeUndefined();
    expect(JSON.stringify(without)).not.toContain(KEY);
  });

  it('the custom endpoint gets its base URL, usage in streams, and no sampling settings', async () => {
    const sent = only(await callOnce(CUSTOM, KEY));
    expect(sent.url).toBe('https://llm.example.com/v1/chat/completions');
    expect(sent.redirect).toBe('error');
    expect(sent.body).toMatchObject({ model: 'some-model' });
    for (const field of ['temperature', 'top_p', 'top_k']) expect(sent.body).not.toHaveProperty(field);
  });
});

describe('Ollama', () => {
  it('calls the loopback server only, with no key and no sampling options', async () => {
    const sent = only(await callOnce(OLLAMA, undefined));
    expect(sent.url).toBe('http://127.0.0.1:11434/api/chat');
    expect(sent.redirect).toBe('error');
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.body).toMatchObject({ model: 'qwen3:4b' });
    const options = (sent.body as { options?: Record<string, unknown> }).options ?? {};
    for (const field of ['temperature', 'top_p', 'top_k']) expect(options).not.toHaveProperty(field);
  });

  it('think is the content value (false by default) and a per-call reasoning never overrides it', async () => {
    const sent = only(await callOnce(OLLAMA, undefined, { reasoning: 'high' }));
    expect((sent.body as { think?: unknown }).think).toBe(false);
  });

  it('tag mode sends no format; a native call sends the schema once (reliable object generation off)', async () => {
    const tag = only(await callOnce(OLLAMA, undefined));
    expect(tag.body).not.toHaveProperty('format');
    const schema: JSONSchema7 = { type: 'object', properties: { say: { type: 'string' } }, required: ['say'] };
    const native = only(await callOnce(OLLAMA, undefined, { output: Output.object({ schema: jsonSchema(schema) }) }));
    expect((native.body as { format?: unknown }).format).toMatchObject(schema);
  });
});

describe('ollamaThink (per-model content value)', () => {
  it('the default unless the model or its family is listed', () => {
    const think = { default: false, models: { 'qwen3:8b': 'low', gpt: true } } as const;
    expect(ollamaThink('llama3.2:3b', think)).toBe(false);
    expect(ollamaThink('Qwen3:8B', think)).toBe('low');
    expect(ollamaThink('qwen3:4b', think)).toBe(false);
    expect(ollamaThink('gpt:20b', think)).toBe(true);
    expect(ollamaThink('qwen3:4b')).toBe(PROVIDER_PRESETS.ollama.think.default);
  });
});

describe('output cap: every call ≤ STEP_OUTPUT_TOKENS_MAX', () => {
  it.each([
    ['a larger caller value', { maxOutputTokens: 50_000 }],
    ['no caller value', {}],
  ] as const)('Anthropic max_tokens with %s', async (_name, extra) => {
    const sent = only(await callOnce(HAIKU, KEY, extra));
    const maxTokens = (sent.body as { max_tokens?: number }).max_tokens;
    expect(maxTokens).toBeDefined();
    expect(maxTokens).toBeLessThanOrEqual(STEP_OUTPUT_TOKENS_MAX);
  });

  it('a smaller caller value is kept', async () => {
    const sent = only(await callOnce(HAIKU, KEY, { maxOutputTokens: 200 }));
    expect((sent.body as { max_tokens?: number }).max_tokens).toBe(200);
  });

  it('Ollama num_predict and the custom endpoint max_tokens are capped too', async () => {
    const ollama = only(await callOnce(OLLAMA, undefined, { maxOutputTokens: 50_000 }));
    expect((ollama.body as { options?: { num_predict?: number } }).options?.num_predict).toBe(STEP_OUTPUT_TOKENS_MAX);
    const custom = only(await callOnce(CUSTOM, KEY, { maxOutputTokens: 50_000 }));
    expect((custom.body as { max_tokens?: number }).max_tokens).toBe(STEP_OUTPUT_TOKENS_MAX);
  });
});

describe('strict middleware: nothing the preset did not choose reaches the wire', () => {
  it('caller headers are dropped', async () => {
    const sent = only(
      await callOnce(HAIKU, KEY, { headers: { 'x-pixmates-test': '1', 'anthropic-beta': 'files-api' } }),
    );
    expect(sent.headers['x-pixmates-test']).toBeUndefined();
    expect(sent.headers['anthropic-beta'] ?? '').not.toContain('files-api');
  });

  it('per-tool provider options and extras are dropped (name, description, schema only)', async () => {
    const withOptions = tool({
      description: 'disk',
      inputSchema: jsonSchema({ type: 'object', properties: {} }),
      inputExamples: [{ input: {} }],
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' }, deferLoading: true } },
      execute: () => 'x',
    });
    const sent = only(
      await callOnce({ ...HAIKU, tools: ['get_disk_usage'] }, KEY, { tools: { get_disk_usage: withOptions } }),
    );
    const [wire] = (sent.body as { tools?: Record<string, unknown>[] }).tools ?? [];
    expect(wire).toMatchObject({ name: 'get_disk_usage', description: 'disk' });
    for (const field of ['cache_control', 'defer_loading', 'input_examples']) expect(wire).not.toHaveProperty(field);
  });

  /** One call with `messages` (and `instructions`); resolves to the refusal (or undefined) and what was sent. */
  async function withMessages(messages: ModelMessage[], instructions?: SystemModelMessage) {
    const rec = recorder();
    const { model } = built(HAIKU, KEY, rec.fetch);
    const error: unknown = await generateText({
      model,
      messages,
      maxRetries: 0,
      ...(instructions === undefined ? {} : { instructions }),
    }).catch((e: unknown) => e);
    return { error, sent: rec.sent };
  }

  it('a file part is refused before any request', async () => {
    const { error, sent } = await withMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'file', data: new Uint8Array([1, 2, 3]), mediaType: 'application/pdf' },
        ],
      },
    ]);
    expect(error).toBeInstanceOf(PixmatesRefusal);
    expect(sent).toEqual([]);
  });

  it('a message-level anthropic.cacheControl passes (the system breakpoint, M2-16)', async () => {
    const { sent } = await withMessages([{ role: 'user', content: 'hi' }], {
      role: 'system',
      content: 'rules',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
    });
    expect(only(sent).body).toMatchObject({ system: [{ text: 'rules', cache_control: { type: 'ephemeral' } }] });
  });

  it.each([
    ['another anthropic key on a message', { anthropic: { cacheControl: { type: 'ephemeral' }, citations: true } }],
    ['another provider namespace', { openai: { store: true } }],
    ['a longer cache TTL', { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } }],
  ] as const)('refuses %s before any request', async (_name, providerOptions) => {
    const { error, sent } = await withMessages([{ role: 'user', content: 'hi', providerOptions }]);
    expect(error).toBeInstanceOf(PixmatesRefusal);
    expect(sent).toEqual([]);
  });

  it('refuses a part-level provider option before any request', async () => {
    const { error, sent } = await withMessages([
      { role: 'user', content: [{ type: 'text', text: 'hi', providerOptions: { anthropic: { citations: true } } }] },
    ]);
    expect(error).toBeInstanceOf(PixmatesRefusal);
    expect(sent).toEqual([]);
  });

  it('the provider’s own echoed reasoning signature passes (a multi-step thinking turn needs it)', async () => {
    const { sent } = await withMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hm', providerOptions: { anthropic: { signature: 'sig' } } },
          { type: 'text', text: 'hello' },
        ],
      },
      { role: 'user', content: 'and?' },
    ]);
    expect(only(sent).body).toMatchObject({
      messages: [{}, { content: [{ type: 'thinking', signature: 'sig' }, { type: 'text' }] }, {}],
    });
  });
});

describe('tools: only the turn’s own function tools reach the call', () => {
  const fn = (description: string) =>
    tool({ description, inputSchema: jsonSchema({ type: 'object', properties: {} }), execute: () => 'x' });

  it('the offered built-in tool goes through', async () => {
    const sent = only(
      await callOnce({ ...OLLAMA, tools: ['get_disk_usage'] }, undefined, { tools: { get_disk_usage: fn('disk') } }),
    );
    const tools = (sent.body as { tools?: { function: { name: string } }[] }).tools ?? [];
    expect(tools.map((t) => t.function.name)).toEqual(['get_disk_usage']);
  });

  it.each([
    ['Ollama web search', OLLAMA, undefined, 'webSearch'],
    ['Ollama web fetch', OLLAMA, undefined, 'webFetch'],
    ['a built-in not offered this turn', OLLAMA, undefined, 'remember_fact'],
    ['a tool on the custom endpoint', CUSTOM, KEY, 'webSearch'],
  ] as const)('refuses %s before any request', async (_name, request, key, name) => {
    const rec = recorder();
    const { model } = built({ ...request, tools: ['get_disk_usage'] }, key, rec.fetch);
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0, tools: { [name]: fn(name) } })).rejects.toThrow(
      /tool/,
    );
    expect(rec.sent).toEqual([]);
  });

  it('refuses a provider-defined tool (Anthropic web search) before any request', async () => {
    const rec = recorder();
    const { model } = built(HAIKU, KEY, rec.fetch);
    const webSearch = anthropic.tools.webSearch_20250305({ maxUses: 1 });
    await expect(
      generateText({ model, prompt: 'hi', maxRetries: 0, tools: { web_search: webSearch } }),
    ).rejects.toThrow(/tool/);
    expect(rec.sent).toEqual([]);
  });
});

describe('noRedirectFetch', () => {
  it('refuses a request to another origin without sending it', async () => {
    const rec = recorder(200);
    const guarded = noRedirectFetch('https://api.anthropic.com', rec.fetch);
    await expect(guarded('https://evil.example.com/v1/messages')).rejects.toThrow(/origin/);
    await expect(guarded(new URL('http://api.anthropic.com/v1/messages'))).rejects.toThrow(/origin/);
    expect(rec.sent).toEqual([]);
  });

  it('forces redirect: error even when the caller asks to follow', async () => {
    const rec = recorder(200);
    await noRedirectFetch('https://api.anthropic.com', rec.fetch)('https://api.anthropic.com/v1/models', {
      redirect: 'follow',
    });
    expect(only(rec.sent).redirect).toBe('error');
  });

  describe('with the real fetch against a loopback server', () => {
    let server: Server | undefined;
    afterEach(async () => {
      await new Promise<void>((resolve) => {
        if (server === undefined) resolve();
        else
          server.close(() => {
            resolve();
          });
      });
      server = undefined;
    });

    it('a redirect is refused and its target never requested', async () => {
      const paths: string[] = [];
      server = createServer((req, res) => {
        paths.push(req.url ?? '');
        res.writeHead(302, { location: '/elsewhere' }).end();
      });
      const listening = server;
      await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
      const { port } = listening.address() as AddressInfo; // listen(0, host) always yields an AddressInfo
      const origin = `http://127.0.0.1:${String(port)}`;
      const error: unknown = await noRedirectFetch(
        origin,
        globalThis.fetch,
      )(`${origin}/api/chat`).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(paths).toEqual(['/api/chat']);
      // The real redirect refusal is a provider error, not «the local server is down».
      expect(failureOfError(error, { cloud: false, local: true })).toBe('provider');
    });
  });
});

describe('structuredMode (M2-14 review: Ollama tag by default, native by allow-list)', () => {
  it('follows the preset; an Ollama model is native only when it or its family is in nativeModels', () => {
    expect(structuredMode('haiku', 'claude-haiku-5-5')).toBe('native');
    expect(structuredMode('openai-compatible', 'x')).toBe('tag');
    expect(structuredMode('ollama', 'my-own-model:7b')).toBe('tag');
    expect(structuredMode('ollama', 'qwen3:4b', [])).toBe('tag');
    expect(structuredMode('ollama', 'qwen3:4b', ['qwen3'])).toBe('native');
    expect(structuredMode('ollama', 'Qwen3:4B', ['qwen3:4b'])).toBe('native');
    expect(structuredMode('ollama', 'qwen3:8b', ['qwen3:4b'])).toBe('tag');
    expect(structuredMode('ollama', 'qwen3-coder:30b', ['qwen3'])).toBe('tag');
  });

  it('buildModel reports tag for an Ollama model not on the allow-list', () => {
    expect(built(OLLAMA, undefined, recorder().fetch).structured).toBe('tag');
  });

  it('the eval override `nativeModels` (M2-25 review) replaces the allow-list for this build only', () => {
    const native = buildModel(OLLAMA, undefined, { fetch: recorder().fetch, nativeModels: ['qwen3'] });
    expect(native.ok && native.structured).toBe('native');
    const none = buildModel(OLLAMA, undefined, { fetch: recorder().fetch, nativeModels: [] });
    expect(none.ok && none.structured).toBe('tag');
    expect(built(OLLAMA, undefined, recorder().fetch).structured).toBe('tag');
  });
});

describe('the eval cache override (`cache`, M2-27 cost with vs without)', () => {
  it('cache: false sends no top-level cache_control; omitted keeps the preset’s', async () => {
    const rec = recorder();
    const result = buildModel(HAIKU, KEY, { fetch: rec.fetch, cache: false });
    if (!result.ok) throw new Error('not built');
    await expect(generateText({ model: result.model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow();
    const sent = only(rec.sent);
    expect(sent.body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    expect(sent.body).not.toHaveProperty('cache_control');
    expect(only(await callOnce(HAIKU, KEY)).body).toMatchObject({ cache_control: { type: 'ephemeral' } });
  });
});

describe('probeProvider (ai:test: free endpoints only)', () => {
  const TAGS = JSON.stringify({ models: [{ name: 'qwen3:4b', model: 'qwen3:4b' }, { name: 'llama3.2:latest' }] });

  it('Anthropic: GET the preset model with the key, no body', async () => {
    const rec = recorder(200, '{}');
    expect(await probeProvider(HAIKU, KEY, { fetch: rec.fetch })).toEqual({ ok: true });
    const sent = only(rec.sent);
    expect(sent).toMatchObject({
      url: 'https://api.anthropic.com/v1/models/claude-haiku-5-5',
      method: 'GET',
      redirect: 'error',
    });
    expect(sent.headers['x-api-key']).toBe(KEY);
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.body).toBeUndefined();
  });

  it('Anthropic: a 404 for the preset model → model-unavailable', async () => {
    expect(await probeProvider(OPUS, KEY, { fetch: recorder(404).fetch })).toEqual({
      ok: false,
      code: 'model-unavailable',
    });
  });

  it('Ollama: GET /api/tags on the loopback server; the model must be installed', async () => {
    const rec = recorder(200, TAGS);
    expect(await probeProvider(OLLAMA, undefined, { fetch: rec.fetch })).toEqual({ ok: true });
    expect(only(rec.sent)).toMatchObject({ url: 'http://127.0.0.1:11434/api/tags', method: 'GET' });
    expect(
      await probeProvider({ ...OLLAMA, modelId: 'Llama3.2' }, undefined, { fetch: recorder(200, TAGS).fetch }),
    ).toEqual({ ok: true });
  });

  it.each([
    ['a model that is not pulled', TAGS, 'mistral:7b', 'local-down'],
    ['another tag of a pulled family', TAGS, 'qwen3:8b', 'local-down'],
    ['a reply that is not the tags list', '{"models":"x"}', 'qwen3:4b', 'provider'],
    ['a reply that is not JSON', 'not json', 'qwen3:4b', 'provider'],
    ['an oversize reply', `{"models":[],"pad":"${'x'.repeat(PROBE_TAGS_MAX_BYTES)}"}`, 'qwen3:4b', 'provider'],
  ] as const)('Ollama: %s → %s', async (_name, body, modelId, code) => {
    expect(await probeProvider({ ...OLLAMA, modelId }, undefined, { fetch: recorder(200, body).fetch })).toEqual({
      ok: false,
      code,
    });
  });

  it('custom: GET <base>/models, Bearer only with a key', async () => {
    const rec = recorder(200);
    await probeProvider(CUSTOM, KEY, { fetch: rec.fetch });
    await probeProvider(CUSTOM, undefined, { fetch: rec.fetch });
    expect(rec.sent.map((s) => [s.url, s.method, s.headers.authorization])).toEqual([
      ['https://llm.example.com/v1/models', 'GET', `Bearer ${KEY}`],
      ['https://llm.example.com/v1/models', 'GET', undefined],
    ]);
  });

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [402, 'auth'],
    [429, 'busy'],
    [529, 'busy'],
    [504, 'timeout'],
    [500, 'provider'],
    [302, 'provider'],
  ] as const)('HTTP %i → %s', async (status, code) => {
    expect(await probeProvider(HAIKU, KEY, { fetch: recorder(status).fetch })).toEqual({ ok: false, code });
  });

  it('a custom 404 is a provider error (only a cloud preset pins its model)', async () => {
    expect(await probeProvider(CUSTOM, KEY, { fetch: recorder(404).fetch })).toEqual({ ok: false, code: 'provider' });
  });

  it('a network failure: local → local-down, cloud → offline; an abort → timeout', async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    expect(await probeProvider(OLLAMA, undefined, { fetch: down })).toEqual({ ok: false, code: 'local-down' });
    expect(await probeProvider(HAIKU, KEY, { fetch: down })).toEqual({ ok: false, code: 'offline' });
    expect(await probeProvider({ ...CUSTOM, baseUrl: 'http://127.0.0.1:1234/v1' }, undefined, { fetch: down })).toEqual(
      { ok: false, code: 'local-down' },
    );
    const controller = new AbortController();
    controller.abort();
    expect(await probeProvider(HAIKU, KEY, { fetch: recorder(200).fetch, signal: controller.signal })).toEqual({
      ok: false,
      code: 'timeout',
    });
  });

  it('a hanging server ends at the probe’s own timeout even without a caller signal', async () => {
    let seen: AbortSignal | undefined;
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        seen = init?.signal ?? undefined;
        seen?.addEventListener('abort', () => {
          reject(seen?.reason instanceof Error ? seen.reason : new DOMException('aborted', 'AbortError'));
        });
      });
    expect(await probeProvider(HAIKU, KEY, { fetch: hang, timeoutMs: 5 })).toEqual({ ok: false, code: 'timeout' });
    expect(seen?.aborted).toBe(true);
  });

  it('an invalid request is refused without a request', async () => {
    const rec = recorder(200);
    expect(
      await probeProvider({ ...OLLAMA, baseUrl: 'http://10.0.0.2:11434' }, undefined, { fetch: rec.fetch }),
    ).toEqual({ ok: false, code: 'provider' });
    expect(rec.sent).toEqual([]);
  });
});

describe('failureOfStatus (codes only; the body is scanned, never forwarded)', () => {
  const CLOUD = { cloud: true } as const;
  it.each([
    [401, undefined, CLOUD, 'auth'],
    [403, undefined, CLOUD, 'auth'],
    [402, undefined, CLOUD, 'auth'],
    [
      400,
      '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}',
      CLOUD,
      'auth',
    ],
    [400, '{"error":{"type":"billing_error","message":"x"}}', CLOUD, 'auth'],
    [
      429,
      '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      { cloud: false },
      'auth',
    ],
    [400, '{"error":{"type":"invalid_request_error","message":"messages: bad"}}', CLOUD, 'provider'],
    [404, undefined, CLOUD, 'model-unavailable'],
    [404, undefined, { cloud: false }, 'provider'],
    [408, undefined, CLOUD, 'timeout'],
    [504, undefined, CLOUD, 'timeout'],
    [429, '{"error":{"type":"rate_limit_error"}}', CLOUD, 'busy'],
    [503, undefined, CLOUD, 'busy'],
    [529, '{"error":{"type":"overloaded_error"}}', CLOUD, 'busy'],
    [500, undefined, CLOUD, 'provider'],
    [418, undefined, CLOUD, 'provider'],
  ] as const)('%i %s → %s', (status, body, where, code) => {
    expect(failureOfStatus(status, { ...where, body })).toBe(code);
  });
});

describe('failureOfError', () => {
  const CLOUD = { cloud: true, local: false } as const;
  const apiError = (statusCode: number, responseBody?: string) =>
    new APICallError({
      message: 'sk-secret in text',
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode,
      ...(responseBody === undefined ? {} : { responseBody }),
    });

  // M2-16: an SDK error that is not an HTTP or network failure (a tool-choice violation, an unknown tool, a bad
  // response) is the provider's fault, never `offline` / `local-down`.
  it('an AI SDK error other than an API call is provider', () => {
    expect(failureOfError(new NoSuchToolError({ toolName: 'x' }), CLOUD)).toBe('provider');
    expect(failureOfError(new InvalidResponseDataError({ data: {} }), { cloud: false, local: true })).toBe('provider');
  });

  it('an APICallError maps by its status; a RetryError by its last error', () => {
    expect(failureOfError(apiError(529), CLOUD)).toBe('busy');
    expect(failureOfError(apiError(404), CLOUD)).toBe('model-unavailable');
    expect(failureOfError(apiError(401), CLOUD)).toBe('auth');
    const retry = new RetryError({
      message: 'x',
      reason: 'maxRetriesExceeded',
      errors: [apiError(500), apiError(503)],
    });
    expect(failureOfError(retry, CLOUD)).toBe('busy');
  });

  it('a Pixmates refusal is a provider error, never offline', () => {
    expect(failureOfError(new PixmatesRefusal('a tool outside this turn'), CLOUD)).toBe('provider');
    expect(failureOfError(new PixmatesRefusal('x'), { cloud: false, local: true })).toBe('provider');
  });

  it('a network TypeError: offline / local-down; one caused by a redirect: provider', () => {
    expect(failureOfError(new TypeError('fetch failed'), CLOUD)).toBe('offline');
    expect(failureOfError(new TypeError('fetch failed'), { cloud: false, local: true })).toBe('local-down');
    const redirect = new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    expect(failureOfError(redirect, CLOUD)).toBe('provider');
  });

  it('the refusals the middleware and noRedirectFetch throw are PixmatesRefusal', async () => {
    const rec = recorder(200);
    const refused: unknown = await noRedirectFetch(
      'https://api.anthropic.com',
      rec.fetch,
    )('https://evil.example.com/').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PixmatesRefusal);
  });
});

describe('the eval seam (`inner`, M2-25): the call guard still wraps the replaced model', () => {
  const fn = (description: string) =>
    tool({ description, inputSchema: jsonSchema({ type: 'object', properties: {} }), execute: () => 'x' });

  it('the inner model gets the guarded call; a tool not offered is refused before it', async () => {
    const rec = recorder();
    const inner = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      },
    });
    const result = buildModel({ ...HAIKU, tools: ['get_disk_usage'] }, KEY, { fetch: rec.fetch, inner: () => inner });
    if (!result.ok) throw new Error('not built');
    await generateText({
      model: result.model,
      prompt: 'hi',
      maxRetries: 0,
      temperature: 0.9,
      tools: { get_disk_usage: fn('disk') },
    });
    const call = only(inner.doGenerateCalls);
    expect(call.temperature).toBeUndefined();
    expect(call.maxOutputTokens).toBe(STEP_OUTPUT_TOKENS_MAX);
    expect((call.tools ?? []).map((t) => (t.type === 'function' ? t.name : t.id))).toEqual(['get_disk_usage']);
    await expect(
      generateText({ model: result.model, prompt: 'hi', maxRetries: 0, tools: { remember_fact: fn('x') } }),
    ).rejects.toThrow(/tool/);
    expect(inner.doGenerateCalls).toHaveLength(1);
    expect(rec.sent).toEqual([]);
  });
});
