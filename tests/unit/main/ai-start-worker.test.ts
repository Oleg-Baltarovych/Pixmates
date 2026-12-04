// M2-02 review: the generic AI worker host (`startWorker`) — fork, stdio drain, validated messages, ready once,
// unexpected exit, idempotent kill. M2-18 builds lazy start / idle unload / restart cap on top of it.
import { describe, expect, it } from 'vitest';
import { startWorker } from '../../../src/main/ai-host/start-worker.ts';
import type { WorkerToMain } from '../../../src/shared/ai-worker.ts';
import { FakeChild } from '../../fixtures/worker-child.ts';

function harness() {
  const child = new FakeChild();
  const messages: WorkerToMain[] = [];
  const exits: number[] = [];
  const logs: string[] = [];
  let spawns = 0;
  let forks = 0;
  const worker = startWorker({
    fork: () => {
      forks++;
      return child;
    },
    onSpawn: () => {
      spawns++;
    },
    onMessage: (message) => messages.push(message),
    onExit: (code) => exits.push(code),
    log: (line) => logs.push(line),
  });
  return { child, worker, messages, exits, logs, spawns: () => spawns, forks: () => forks };
}

describe('startWorker', () => {
  it('forks once and drains both stdio pipes', () => {
    const h = harness();
    expect(h.forks()).toBe(1);
    expect(h.child.resumed).toBe(2);
    h.child.emit('spawn');
    expect(h.spawns()).toBe(1);
  });

  it('hands on only contract-valid messages, ready exactly once', () => {
    const h = harness();
    h.child.emit('message', { type: 'ready', uptimeMs: 10 });
    h.child.emit('message', { type: 'ready', uptimeMs: 11 });
    h.child.emit('message', { type: 'perf-loaded', models: 3, buildMs: 2 });
    h.child.emit('message', { type: 'delta', text: 'hi' });
    expect(h.messages).toEqual([
      { type: 'ready', uptimeMs: 10 },
      { type: 'perf-loaded', models: 3, buildMs: 2 },
    ]);
    expect(h.logs).toEqual(['[ai] worker said ready twice (ignored)', '[ai] worker message refused']);
  });

  it('posts to a live worker; kill is idempotent and silences the exit', () => {
    const h = harness();
    h.worker.post({ type: 'perf-load' });
    expect(h.child.sent).toEqual([{ type: 'perf-load' }]);
    h.worker.kill();
    h.worker.kill();
    expect(h.child.killed).toBe(1);
    h.worker.post({ type: 'perf-load' });
    expect(h.child.sent).toHaveLength(1);
    h.child.emit('exit', 0);
    expect(h.exits).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it('reports an unexpected exit once; kill after it does not kill a dead process', () => {
    const h = harness();
    h.child.emit('exit', 3);
    expect(h.exits).toEqual([3]);
    expect(h.logs).toEqual(['[ai] worker exited (code 3)']);
    h.worker.post({ type: 'perf-load' });
    h.worker.kill();
    expect(h.child.sent).toEqual([]);
    expect(h.child.killed).toBe(0);
  });

  it('a fork that throws is logged by name, not thrown; the handle stays safe', () => {
    const logs: string[] = [];
    const exits: number[] = [];
    const worker = startWorker({
      fork: () => {
        throw new Error('spawn failed C:\\secret');
      },
      onMessage: () => undefined,
      onExit: (code) => exits.push(code),
      log: (line) => logs.push(line),
    });
    expect(logs).toEqual(['[ai] worker fork failed: Error']);
    expect(() => {
      worker.post({ type: 'perf-load' });
      worker.kill();
    }).not.toThrow();
    expect(exits).toEqual([]);
  });
});
