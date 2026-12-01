// M2-02 (ADR 017 §2, ADR 003 addendum): the worker side of the spike. It says `ready` once loaded, builds the
// provider model instances on `perf-load` with explicit dummy settings, and never touches the network for it.
import { describe, expect, it, vi } from 'vitest';
import { buildPerfModels } from '../../../src/main/ai/perf-load.ts';
import { createWorkerLoop } from '../../../src/main/ai/worker.ts';

describe('buildPerfModels', () => {
  it('builds one model instance per provider package, explicitly configured, without a request', () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network in perf-load')));
    const models = buildPerfModels(fetch);
    // Instances, never string ids (a string resolves through the Vercel gateway: ADR 003 addendum). Shape and count
    // only: each provider's own `provider` string is an SDK internal.
    expect(models).toHaveLength(3);
    for (const model of models) {
      expect(model).toMatchObject({ modelId: 'perf-load' });
      expect(typeof model.doGenerate).toBe('function');
      expect(typeof model.doStream).toBe('function');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads no provider settings from the environment', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://evil.example');
    vi.stubEnv('OLLAMA_HOST', 'http://evil.example');
    try {
      const fetch = vi.fn(() => Promise.reject(new Error('no network')));
      expect(() => buildPerfModels(fetch)).not.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('createWorkerLoop', () => {
  function loop() {
    const posted: unknown[] = [];
    let t = 300;
    const build = vi.fn(() => {
      t += 12;
      return [{}, {}, {}] as const;
    });
    const worker = createWorkerLoop({ post: (m) => posted.push(m), now: () => t, build });
    return { worker, posted, build };
  }

  it('start says ready with the uptime', () => {
    const { worker, posted } = loop();
    worker.start();
    expect(posted).toEqual([{ type: 'ready', uptimeMs: 300 }]);
  });

  it('perf-load builds the models and reports their count and build time', () => {
    const { worker, posted, build } = loop();
    worker.onMessage({ type: 'perf-load' });
    expect(build).toHaveBeenCalledOnce();
    expect(posted).toEqual([{ type: 'perf-loaded', models: 3, buildMs: 12 }]);
  });

  // No message text crosses the port: an SDK error can echo a key, a base URL or a header.
  it('a build that throws posts a typed error code and nothing else', () => {
    const posted: unknown[] = [];
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => {
        throw new Error('bad key sk-ant-secret');
      },
    });
    expect(() => {
      worker.onMessage({ type: 'perf-load' });
    }).not.toThrow();
    expect(posted).toEqual([{ type: 'error', code: 'build-failed' }]);
  });

  it('ignores anything outside the contract', () => {
    const { worker, posted, build } = loop();
    worker.onMessage({ type: 'perf-load', extra: 1 });
    worker.onMessage({ type: 'turn', key: 'sk-x' });
    worker.onMessage('perf-load');
    expect(build).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});
