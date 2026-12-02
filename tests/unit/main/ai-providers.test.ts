// M2-14 (`main/ai/providers.ts`, ADR 003 addendum, ADR 017): provider model instances are built per turn from the turn's
// own preset, model, base URL and key. No network: every request goes to a recording `fetch` (one loopback server test
// checks the real redirect refusal). Fake keys only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { anthropic } from '@ai-sdk/anthropic';
import { generateText, jsonSchema, tool } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  anthropicProviderOptions,
  buildModel,
  noRedirectFetch,
  probeProvider,
  requireInstance,
  structuredMode,
  type ProviderRequest,
} from '../../../src/main/ai/providers.ts';
import { PROVIDER_PRESETS } from '../../../src/content/providers.ts';

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

/** A `fetch` that records each request and answers `status` (no body worth parsing: the call then fails). */
function recorder(status = 500): { fetch: typeof fetch; sent: Sent[] } {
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
    return Promise.resolve(new Response('{"error":{"type":"x","message":"x"}}', { status }));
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
      await expect(noRedirectFetch(origin, globalThis.fetch)(`${origin}/api/chat`)).rejects.toThrow();
      expect(paths).toEqual(['/api/chat']);
    });
  });
});

describe('structuredMode (M2-14 Ollama decision: per-model override)', () => {
  it('follows the preset; an Ollama model in tagModels gets tag mode by id or family', () => {
    expect(structuredMode('haiku', 'claude-haiku-5-5')).toBe('native');
    expect(structuredMode('openai-compatible', 'x')).toBe('tag');
    expect(structuredMode('ollama', 'qwen3:4b')).toBe('native');
    expect(structuredMode('ollama', 'tiny:1b', ['tiny'])).toBe('tag');
    expect(structuredMode('ollama', 'Tiny:1B', ['tiny:1b'])).toBe('tag');
    expect(structuredMode('ollama', 'tinyllama:1b', ['tiny'])).toBe('native');
  });
});

describe('probeProvider (ai:test: free endpoints only)', () => {
  it('Anthropic: GET the models list with the key, no body', async () => {
    const rec = recorder(200);
    expect(await probeProvider(HAIKU, KEY, { fetch: rec.fetch })).toEqual({ ok: true });
    const sent = only(rec.sent);
    expect(sent).toMatchObject({
      url: 'https://api.anthropic.com/v1/models?limit=1',
      method: 'GET',
      redirect: 'error',
    });
    expect(sent.headers['x-api-key']).toBe(KEY);
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.body).toBeUndefined();
  });

  it('Ollama: GET /api/tags on the loopback server', async () => {
    const rec = recorder(200);
    expect(await probeProvider(OLLAMA, undefined, { fetch: rec.fetch })).toEqual({ ok: true });
    expect(only(rec.sent)).toMatchObject({ url: 'http://127.0.0.1:11434/api/tags', method: 'GET' });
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
    [429, 'provider'],
    [500, 'provider'],
    [302, 'provider'],
  ] as const)('HTTP %i → %s', async (status, code) => {
    expect(await probeProvider(HAIKU, KEY, { fetch: recorder(status).fetch })).toEqual({ ok: false, code });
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

  it('an invalid request is refused without a request', async () => {
    const rec = recorder(200);
    expect(
      await probeProvider({ ...OLLAMA, baseUrl: 'http://10.0.0.2:11434' }, undefined, { fetch: rec.fetch }),
    ).toEqual({ ok: false, code: 'provider' });
    expect(rec.sent).toEqual([]);
  });
});
