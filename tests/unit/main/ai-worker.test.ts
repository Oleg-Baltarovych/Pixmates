// M2-02 (ADR 017 §2, ADR 003 addendum): the worker side of the spike. It says `ready` once loaded, builds the
// provider model instances on `perf-load` with explicit dummy settings, and never touches the network for it.
import { describe, expect, it, vi } from 'vitest';
import { SAY_MAX } from '../../../src/content/ai.ts';
import { buildPerfModels } from '../../../src/main/ai/perf-load.ts';
import {
  createWorkerLoop,
  refuseTurns,
  type TurnOutcome,
  type TurnRun,
  type TurnRunner,
} from '../../../src/main/ai/worker.ts';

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
    const worker = createWorkerLoop({ post: (m) => posted.push(m), now: () => t, build, runTurn: refuseTurns });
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
      runTurn: refuseTurns,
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

// M2-08 (M2-02 security review m4): the `turn` message carries the key for that turn only. The loop hands the runner
// a keyless request and a one-shot `takeKey`; once read, or once the turn ends (done, failed, aborted, thrown), the
// key is gone from the worker's state. The turn's end is a code or an explicit `aborted`, never SDK text.
describe('createWorkerLoop turns', () => {
  const SECRET = 'sk-ant-api03-SECRET_value-123';
  const turnMessage = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'turn',
    id,
    preset: 'haiku',
    modelId: 'claude-haiku-5-5',
    key: SECRET,
    system: 'You are Mira.',
    messages: [{ role: 'user', text: 'Hi' }],
    tools: ['get_top_processes'],
    taint: [],
    maxSteps: 4,
    ...over,
  });
  const localTurn = (id: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(
        turnMessage(id, { preset: 'ollama', modelId: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434' }),
      ).filter(([name]) => name !== 'key'),
    );

  interface Pending {
    readonly run: TurnRun;
    readonly resolve: (outcome: TurnOutcome) => void;
    readonly reject: (error: unknown) => void;
    readonly results: unknown[];
  }

  function turnLoop() {
    const posted: unknown[] = [];
    const runs: Pending[] = [];
    const runTurn: TurnRunner = (run) => {
      const results: unknown[] = [];
      const ended = new Promise<TurnOutcome>((resolve, reject) => {
        runs.push({ run, resolve, reject, results });
      });
      return { ended, toolResult: (r) => results.push(r) };
    };
    const worker = createWorkerLoop({ post: (m) => posted.push(m), now: () => 0, build: () => [], runTurn });
    const at = (i: number): Pending => {
      const p = runs[i];
      if (p === undefined) throw new Error(`no run #${String(i)}`);
      return p;
    };
    return { worker, posted, runs, at };
  }

  const flush = () =>
    new Promise<void>((r) => {
      setTimeout(r, 0);
    });

  it('hands the runner a keyless request and the key once', () => {
    const { worker, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    const { run } = at(0);
    expect(run.turn).not.toHaveProperty('key');
    expect(JSON.stringify(run.turn)).not.toContain(SECRET);
    expect(run.turn).toMatchObject({ id: 't1', preset: 'haiku', tools: ['get_top_processes'] });
    expect(run.takeKey()).toBe(SECRET);
    expect(run.takeKey()).toBeUndefined();
  });

  it.each([
    [
      'done',
      (p: Pending) => {
        p.resolve({ kind: 'done', reply: { emotion: 'happy', say: 'Hi!' } });
      },
    ],
    [
      'a failure',
      (p: Pending) => {
        p.resolve({ kind: 'stopped', code: 'auth' });
      },
    ],
    [
      'a throw',
      (p: Pending) => {
        p.reject(new Error(`401 ${SECRET}`));
      },
    ],
  ])('holds no key after the turn ends with %s, even if the runner never read it', async (_name, end) => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    const pending = at(0);
    end(pending);
    await flush();
    expect(pending.run.takeKey()).toBeUndefined();
    expect(JSON.stringify(posted)).not.toContain(SECRET);
    expect(JSON.stringify(posted)).not.toContain('401');
  });

  it('holds no key after an abort', () => {
    const { worker, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage({ type: 'abort', id: 't1' });
    expect(at(0).run.takeKey()).toBeUndefined();
  });

  it('the next turn never sees the previous key', async () => {
    const { worker, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    at(0).resolve({ kind: 'stopped', code: 'timeout' });
    await flush();
    worker.onMessage(localTurn('t2'));
    expect(at(1).run.turn).toMatchObject({ id: 't2', preset: 'ollama' });
    expect(at(1).run.takeKey()).toBeUndefined();
  });

  it('posts done with the reply, or stopped with the failure code', async () => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    at(0).resolve({ kind: 'done', reply: { emotion: 'happy', say: 'Hi!', action: 'wave' } });
    await flush();
    worker.onMessage(turnMessage('t2'));
    at(1).resolve({ kind: 'stopped', code: 'offline' });
    await flush();
    worker.onMessage(turnMessage('t3'));
    at(2).reject(new Error('boom'));
    await flush();
    expect(posted).toEqual([
      { type: 'done', id: 't1', reply: { emotion: 'happy', say: 'Hi!', action: 'wave' } },
      { type: 'stopped', id: 't2', code: 'offline' },
      { type: 'stopped', id: 't3', code: 'provider' },
    ]);
  });

  it('a runner that throws synchronously ends the turn as provider and frees the slot', () => {
    const posted: unknown[] = [];
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: () => {
        throw new Error(SECRET);
      },
    });
    worker.onMessage(turnMessage('t1'));
    worker.onMessage(turnMessage('t2'));
    expect(posted).toEqual([
      { type: 'stopped', id: 't1', code: 'provider' },
      { type: 'stopped', id: 't2', code: 'provider' },
    ]);
  });

  it('abort signals the runner, ends with an explicit aborted at once and drops what follows', async () => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    const pending = at(0);
    worker.onMessage({ type: 'abort', id: 't1' });
    expect(pending.run.signal.aborted).toBe(true);
    expect(posted).toEqual([{ type: 'stopped', id: 't1', code: 'aborted' }]);
    pending.run.emit({ type: 'delta', text: 'late' });
    pending.resolve({ kind: 'done', reply: { emotion: 'happy', say: 'late' } });
    await flush();
    expect(posted).toHaveLength(1);
    // The slot is free: a new turn runs.
    worker.onMessage(turnMessage('t2'));
    expect(at(1).run.turn.id).toBe('t2');
  });

  it('an abort for another turn id changes nothing', () => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage({ type: 'abort', id: 'other' });
    expect(at(0).run.signal.aborted).toBe(false);
    expect(posted).toEqual([]);
  });

  it('stream messages carry the turn id', () => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    at(0).run.emit({ type: 'emotion', emotion: 'think' });
    at(0).run.emit({ type: 'delta', text: 'Hm' });
    expect(posted).toEqual([
      { type: 'emotion', id: 't1', emotion: 'think' },
      { type: 'delta', id: 't1', text: 'Hm' },
    ]);
  });

  it('routes tool results to the running turn only', () => {
    const { worker, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage({ type: 'tool-result', id: 't1', callId: 'c1', ok: true, text: 'data' });
    worker.onMessage({ type: 'tool-result', id: 'old', callId: 'c2', ok: true, text: 'stale' });
    expect(at(0).results).toEqual([{ callId: 'c1', ok: true, text: 'data' }]);
  });

  it('one turn at a time: a second turn while one runs is refused, the first keeps running', () => {
    const { worker, posted, runs, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage(turnMessage('t2'));
    expect(runs).toHaveLength(1);
    expect(posted).toEqual([{ type: 'stopped', id: 't2', code: 'provider' }]);
    expect(at(0).run.signal.aborted).toBe(false);
  });

  it('a repeated turn with the running id is ignored silently', () => {
    const { worker, posted, runs, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage(turnMessage('t1'));
    expect(runs).toHaveLength(1);
    expect(posted).toEqual([]);
    expect(at(0).run.signal.aborted).toBe(false);
  });

  it('after an abort the slot stays busy until the runner settles: a runner ignoring the signal cannot overlap', async () => {
    const { worker, posted, runs, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage({ type: 'abort', id: 't1' });
    worker.onMessage(turnMessage('t2'));
    expect(runs).toHaveLength(1);
    expect(posted).toEqual([
      { type: 'stopped', id: 't1', code: 'aborted' },
      { type: 'stopped', id: 't2', code: 'provider' },
    ]);
    // The runner ignores the signal and keeps streaming: nothing reaches main.
    at(0).run.emit({ type: 'delta', text: 'still going' });
    expect(posted).toHaveLength(2);
    at(0).resolve({ kind: 'done', reply: { emotion: 'happy', say: 'late' } });
    await flush();
    worker.onMessage(turnMessage('t3'));
    expect(runs).toHaveLength(2);
    expect(at(1).run.turn.id).toBe('t3');
    expect(posted).toHaveLength(2);
  });

  it('an aborted turn that settled leaves the next turn alone (late emits, ends and tool results)', async () => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('a'));
    worker.onMessage({ type: 'abort', id: 'a' });
    at(0).reject(new Error('aborted'));
    await flush();
    worker.onMessage(turnMessage('b'));
    worker.onMessage({ type: 'tool-result', id: 'a', callId: 'c1', ok: true, text: 'stale' });
    at(0).run.emit({ type: 'delta', text: 'from a' });
    at(1).run.emit({ type: 'delta', text: 'from b' });
    at(1).resolve({ kind: 'done', reply: { emotion: 'happy', say: 'B!' } });
    await flush();
    expect(at(0).results).toEqual([]);
    expect(at(1).results).toEqual([]);
    expect(posted).toEqual([
      { type: 'stopped', id: 'a', code: 'aborted' },
      { type: 'delta', id: 'b', text: 'from b' },
      { type: 'done', id: 'b', reply: { emotion: 'happy', say: 'B!' } },
    ]);
  });

  it('a tool result after an abort is not routed', () => {
    const { worker, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    worker.onMessage({ type: 'abort', id: 't1' });
    worker.onMessage({ type: 'tool-result', id: 't1', callId: 'c1', ok: true, text: 'late' });
    expect(at(0).results).toEqual([]);
  });

  it.each([
    ['an empty say', { kind: 'done', reply: { emotion: 'happy', say: '' } }],
    ['an oversize say', { kind: 'done', reply: { emotion: 'happy', say: 'x'.repeat(SAY_MAX + 1) } }],
    ['an unknown emotion', { kind: 'done', reply: { emotion: 'walk', say: 'hi' } }],
    ['an extra reply field', { kind: 'done', reply: { emotion: 'happy', say: 'hi', key: SECRET } }],
    ['an unknown failure code', { kind: 'stopped', code: 'teapot' }],
    ['an unknown outcome kind', { kind: 'maybe' }],
  ])('a runner outcome with %s ends the turn as provider', async (_name, outcome) => {
    const { worker, posted, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    // The runner is untyped at run time: whatever it resolves is checked before it crosses the port.
    at(0).resolve(outcome as TurnOutcome);
    await flush();
    expect(posted).toEqual([{ type: 'stopped', id: 't1', code: 'provider' }]);
    worker.onMessage(turnMessage('t2'));
    expect(at(1).run.turn.id).toBe('t2');
  });

  it('an emit outside the contract is dropped and ends the turn as provider; the slot drains first', async () => {
    const { worker, posted, runs, at } = turnLoop();
    worker.onMessage(turnMessage('t1'));
    at(0).run.emit({ type: 'delta', text: 'ok' });
    at(0).run.emit({ type: 'delta', text: 'x'.repeat(SAY_MAX + 1) });
    expect(at(0).run.signal.aborted).toBe(true);
    at(0).run.emit({ type: 'delta', text: 'after' });
    worker.onMessage(turnMessage('t2'));
    expect(runs).toHaveLength(1);
    expect(posted).toEqual([
      { type: 'delta', id: 't1', text: 'ok' },
      { type: 'stopped', id: 't1', code: 'provider' },
      { type: 'stopped', id: 't2', code: 'provider' },
    ]);
    at(0).resolve({ kind: 'done', reply: { emotion: 'happy', say: 'late' } });
    await flush();
    worker.onMessage(turnMessage('t3'));
    expect(runs).toHaveLength(2);
  });

  it('a post that throws breaks neither the loop nor the end chain', async () => {
    let fail = true;
    const posted: unknown[] = [];
    let resolveRun: (outcome: TurnOutcome) => void = () => undefined;
    const worker = createWorkerLoop({
      post: (m) => {
        if (fail) throw new Error('port closed');
        posted.push(m);
      },
      now: () => 0,
      build: () => [],
      runTurn: () => ({
        ended: new Promise<TurnOutcome>((resolve) => {
          resolveRun = resolve;
        }),
        toolResult: () => undefined,
      }),
    });
    expect(() => {
      worker.onMessage(turnMessage('t1'));
    }).not.toThrow();
    resolveRun({ kind: 'done', reply: { emotion: 'happy', say: 'hi' } });
    await flush();
    fail = false;
    worker.onMessage(turnMessage('t2'));
    resolveRun({ kind: 'stopped', code: 'timeout' });
    await flush();
    expect(posted).toEqual([{ type: 'stopped', id: 't2', code: 'timeout' }]);
  });

  it('a turn outside the contract never reaches the runner', () => {
    const { worker, runs } = turnLoop();
    worker.onMessage(turnMessage('t1', { extra: true }));
    worker.onMessage(turnMessage('t1', { key: 'k'.repeat(10_000) }));
    expect(runs).toHaveLength(0);
  });

  it('until M2-16, refuseTurns ends every turn as provider without reading the key', async () => {
    const posted: unknown[] = [];
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: refuseTurns,
    });
    worker.onMessage(turnMessage('t1'));
    await flush();
    expect(posted).toEqual([{ type: 'stopped', id: 't1', code: 'provider' }]);
  });
});

// M2-18: a `busy` end carries the provider's retry-after (bounded), and `ai:test` runs as a `probe` beside the turns
// (its key only for that probe, its answer a code).
describe('createWorkerLoop retry-after and probes', () => {
  const PROBE_KEY = 'sk-ant-api03-PROBE_value-456';
  const probeMessage = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'probe',
    id,
    preset: 'haiku',
    modelId: 'claude-haiku-5-5',
    key: PROBE_KEY,
    ...over,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('a busy end posts its retry-after; any other end drops it', async () => {
    const posted: unknown[] = [];
    let outcome: TurnOutcome = { kind: 'stopped', code: 'busy', retryAfterS: 30 };
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: () => ({ ended: Promise.resolve(outcome), toolResult: () => undefined }),
    });
    const turn = (id: string) => ({
      type: 'turn',
      id,
      preset: 'haiku',
      modelId: 'claude-haiku-5-5',
      key: PROBE_KEY,
      system: 's',
      messages: [{ role: 'user', text: 'Hi' }],
      tools: [],
      taint: [],
      maxSteps: 4,
    });
    worker.onMessage(turn('t1'));
    await settle();
    outcome = { kind: 'stopped', code: 'timeout', retryAfterS: 30 };
    worker.onMessage(turn('t2'));
    await settle();
    expect(posted).toEqual([
      { type: 'stopped', id: 't1', code: 'busy', retryAfterS: 30 },
      { type: 'stopped', id: 't2', code: 'timeout' },
    ]);
  });

  it('a probe runs with its key and answers with a code', async () => {
    const posted: unknown[] = [];
    const probe = vi.fn(() => Promise.resolve('auth' as const));
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: refuseTurns,
      probe,
    });
    worker.onMessage(probeMessage('p1'));
    await settle();
    expect(probe).toHaveBeenCalledWith({ preset: 'haiku', modelId: 'claude-haiku-5-5' }, PROBE_KEY);
    expect(posted).toEqual([{ type: 'probe-result', id: 'p1', code: 'auth' }]);
  });

  it('a probe that throws or answers outside the codes is provider; one outside the contract never runs', async () => {
    const posted: unknown[] = [];
    let answer: () => Promise<unknown> = () => Promise.reject(new Error(`bad ${PROBE_KEY}`));
    const probe = vi.fn(() => answer() as Promise<'ok'>);
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: refuseTurns,
      probe,
    });
    worker.onMessage(probeMessage('p1'));
    await settle();
    answer = () => Promise.resolve('teapot');
    worker.onMessage(probeMessage('p2'));
    await settle();
    worker.onMessage(probeMessage('p3', { baseUrl: 'https://api.example.com' }));
    await settle();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(posted).toEqual([
      { type: 'probe-result', id: 'p1', code: 'provider' },
      { type: 'probe-result', id: 'p2', code: 'provider' },
    ]);
    expect(JSON.stringify(posted)).not.toContain(PROBE_KEY);
  });

  it('without a probe runner every probe is provider', async () => {
    const posted: unknown[] = [];
    const worker = createWorkerLoop({
      post: (m) => posted.push(m),
      now: () => 0,
      build: () => [],
      runTurn: refuseTurns,
    });
    worker.onMessage(probeMessage('p1'));
    await settle();
    expect(posted).toEqual([{ type: 'probe-result', id: 'p1', code: 'provider' }]);
  });
});
