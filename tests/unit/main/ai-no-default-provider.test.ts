// M2-02 security review m4 (ADR 003 addendum): a string model id resolves through `globalThis.AI_SDK_DEFAULT_PROVIDER`,
// and when that is unset, through the Vercel AI gateway (a network call with env credentials). The worker entry
// installs a provider that refuses every string id before any other code runs. Plain Node: no Electron.
import { generateText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installNoDefaultProvider, NO_DEFAULT_PROVIDER } from '../../../src/main/ai/no-default-provider.ts';

const saved = globalThis.AI_SDK_DEFAULT_PROVIDER;
afterEach(() => {
  globalThis.AI_SDK_DEFAULT_PROVIDER = saved;
  vi.unstubAllGlobals();
});

describe('NO_DEFAULT_PROVIDER', () => {
  it.each(['languageModel', 'embeddingModel', 'imageModel', 'transcriptionModel', 'speechModel', 'rerankingModel'])(
    '%s throws for any id',
    (method) => {
      const factory: unknown = Reflect.get(NO_DEFAULT_PROVIDER, method);
      expect(typeof factory).toBe('function');
      expect(() =>
        Reflect.apply(factory as (id: string) => unknown, NO_DEFAULT_PROVIDER, ['anthropic/claude']),
      ).toThrow(/string model ids are refused/);
    },
  );
});

describe('installNoDefaultProvider', () => {
  it('sets the global, and a string model id then fails in the SDK without any request', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network')));
    vi.stubGlobal('fetch', fetch);
    installNoDefaultProvider(globalThis);
    expect(globalThis.AI_SDK_DEFAULT_PROVIDER).toBe(NO_DEFAULT_PROVIDER);
    await expect(generateText({ model: 'anthropic/claude-haiku', prompt: 'hi', maxRetries: 0 })).rejects.toThrow(
      /string model ids are refused/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
