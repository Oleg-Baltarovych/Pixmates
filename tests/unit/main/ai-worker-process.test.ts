// M2-02 (ADR 017 §2): main forks the AI utility process with an explicit minimal env (never `process.env`), and the
// production switch `--perf-ai-load` starts it after ready, has it build its providers and logs the cold start.
import { describe, expect, it } from 'vitest';
import {
  AI_WORKER_FILE,
  aiWorkerEnv,
  aiWorkerForkOptions,
  perfAiLoadArg,
  startPerfAiLoad,
} from '../../../src/main/ai-host/worker-process.ts';
import { FakeChild } from '../../fixtures/worker-child.ts';

describe('aiWorkerEnv (explicit minimal env)', () => {
  const full = {
    SystemRoot: 'C:\\WINDOWS',
    PATH: 'C:\\Windows\\system32;C:\\tools',
    USERPROFILE: 'C:\\Users\\me',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    ANTHROPIC_BASE_URL: 'https://evil.example',
    OPENAI_API_KEY: 'sk-secret',
    OLLAMA_API_KEY: 'secret',
    OLLAMA_HOST: 'http://evil.example',
    NODE_OPTIONS: '--require C:\\evil.js',
    ELECTRON_RUN_AS_NODE: '1',
    HTTPS_PROXY: 'http://proxy',
    AI_GATEWAY_API_KEY: 'secret',
    VERCEL_OIDC_TOKEN: 'secret',
  };

  it('keeps only SystemRoot (Winsock needs it), nothing else from the parent', () => {
    expect(aiWorkerEnv(full)).toEqual({ SystemRoot: 'C:\\WINDOWS' });
  });

  it('finds SystemRoot in any case (Windows env names are case-insensitive) and writes it canonically', () => {
    expect(aiWorkerEnv({ SYSTEMROOT: 'C:\\Windows' })).toEqual({ SystemRoot: 'C:\\Windows' });
  });

  it.each([
    ['absent', {}],
    ['empty', { SystemRoot: '' }],
    ['relative', { SystemRoot: 'Windows' }],
    ['a share', { SystemRoot: '\\\\host\\share' }],
  ])('drops SystemRoot when %s', (_name, env) => {
    expect(aiWorkerEnv(env)).toEqual({});
  });

  it('fork options: the service name, piped stdio and exactly the env given', () => {
    const env = { SystemRoot: 'C:\\WINDOWS' };
    expect(aiWorkerForkOptions(env)).toEqual({ serviceName: 'Pixmates AI', stdio: 'pipe', env });
    expect(AI_WORKER_FILE).toBe('ai-worker.js');
  });
});

describe('perfAiLoadArg', () => {
  it('is on only for the exact --perf-ai-load switch', () => {
    expect(perfAiLoadArg(['Pixmates.exe', '--perf-seed=1', '--perf-ai-load'])).toBe(true);
    expect(perfAiLoadArg(['Pixmates.exe', '--perf-seed=1'])).toBe(false);
    expect(perfAiLoadArg(['Pixmates.exe', '--perf-ai-load=1', '--perf-ai-loader'])).toBe(false);
  });
});

function harness(samples = 1) {
  let t = 1000;
  const logs: string[] = [];
  const children: FakeChild[] = [];
  const run = startPerfAiLoad({
    fork: () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    now: () => t,
    log: (line) => logs.push(line),
    samples,
  });
  const child = (i = 0): FakeChild => {
    const found = children[i];
    if (found === undefined) throw new Error(`no fork #${String(i)}`);
    return found;
  };
  return {
    get child() {
      return child(0);
    },
    childAt: child,
    logs,
    run,
    forks: () => children.length,
    at: (ms: number) => {
      t = ms;
    },
  };
}

describe('startPerfAiLoad', () => {
  it('forks once, asks for the providers after ready and logs the cold start', () => {
    const h = harness();
    expect(h.forks()).toBe(1);
    // Piped stdio is drained (discarded), so a chatty worker can never block on a full pipe.
    expect(h.child.resumed).toBe(2);
    h.at(1040);
    h.child.emit('spawn');
    h.at(1400);
    h.child.emit('message', { type: 'ready', uptimeMs: 330 });
    expect(h.child.sent).toEqual([{ type: 'perf-load' }]);
    h.at(1425);
    h.child.emit('message', { type: 'perf-loaded', models: 3, buildMs: 20 });
    expect(h.logs).toEqual([
      '[ai] perf-ai-load #1/1: spawn 40 ms, worker ready 400 ms (worker uptime 330 ms), 3 models built in 20 ms, cold start 425 ms',
    ]);
    // The only (last) sample stays loaded.
    expect(h.child.killed).toBe(0);
  });

  it('times several cold starts in a row: each worker but the last ends, the next forks only after it exited', () => {
    const h = harness(3);
    for (let i = 0; i < 3; i++) {
      // The first fork happens at t = 1000 (harness start), each next one when the previous worker exits.
      const base = i === 0 ? 1000 : 10_000 * (i + 1);
      h.at(base);
      if (i > 0) {
        h.childAt(i - 1).emit('exit', 0);
        expect(h.forks()).toBe(i + 1);
      }
      const c = h.childAt(i);
      h.at(base + 300 + i);
      c.emit('message', { type: 'ready', uptimeMs: 250 });
      h.at(base + 310 + i);
      c.emit('message', { type: 'perf-loaded', models: 3, buildMs: 2 });
      // Not forked yet: the killed worker has not exited.
      expect(h.forks()).toBe(i + 1);
    }
    expect([h.childAt(0).killed, h.childAt(1).killed, h.childAt(2).killed]).toEqual([1, 1, 0]);
    expect(h.logs.map((line) => /#(\d\/\d).*cold start (\d+) ms$/.exec(line)?.slice(1))).toEqual([
      ['1/3', '310'],
      ['2/3', '311'],
      ['3/3', '312'],
    ]);
    // The kills are quiet: no exit is logged as unexpected.
    expect(h.logs).toHaveLength(3);
    h.run.dispose();
    expect(h.childAt(2).killed).toBe(1);
  });

  it('dispose during the series kills the live worker and forks no more', () => {
    const h = harness(3);
    h.child.emit('message', { type: 'ready', uptimeMs: 250 });
    h.child.emit('message', { type: 'perf-loaded', models: 3, buildMs: 2 });
    h.run.dispose();
    h.child.emit('exit', 0);
    expect(h.forks()).toBe(1);
  });

  it('an unexpected exit ends the series', () => {
    const h = harness(3);
    h.child.emit('exit', 3);
    expect(h.forks()).toBe(1);
    expect(h.logs).toEqual(['[ai] worker exited (code 3)']);
  });

  it('a second ready does not start a second build', () => {
    const h = harness();
    h.child.emit('message', { type: 'ready', uptimeMs: 330 });
    h.child.emit('message', { type: 'ready', uptimeMs: 331 });
    expect(h.child.sent).toEqual([{ type: 'perf-load' }]);
    expect(h.logs).toEqual(['[ai] worker said ready twice (ignored)']);
  });

  it('logs a worker error code once, with no text from the worker', () => {
    const h = harness();
    h.child.emit('message', { type: 'ready', uptimeMs: 330 });
    h.child.emit('message', { type: 'error', code: 'build-failed' });
    h.child.emit('message', { type: 'error', code: 'build-failed' });
    expect(h.logs).toEqual(['[ai] worker error: build-failed']);
  });

  it('refuses a malformed worker message without acting on it', () => {
    const h = harness();
    h.child.emit('message', { type: 'ready', uptimeMs: 1, extra: true });
    h.child.emit('message', 'ready');
    expect(h.child.sent).toEqual([]);
    expect(h.logs).toEqual(['[ai] worker message refused', '[ai] worker message refused']);
  });

  it('logs an unexpected exit with its code; dispose kills a live worker once and stays quiet', () => {
    const h = harness();
    h.child.emit('exit', 3);
    expect(h.logs).toEqual(['[ai] worker exited (code 3)']);
    h.run.dispose();
    expect(h.child.killed).toBe(0);

    const live = harness();
    live.run.dispose();
    live.run.dispose();
    expect(live.child.killed).toBe(1);
    live.child.emit('exit', 0);
    expect(live.logs).toEqual([]);
  });
});
