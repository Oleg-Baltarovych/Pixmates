// M2-18 (ADR 017 §2, D-41): the AI worker's lifecycle on top of `startWorker` — started lazily by the first message,
// messages held until `ready`, ended after `AI_UNLOAD_IDLE_MS` with nothing holding it (a running turn, a probe, the
// chat window), restarted after a crash at most `AI_WORKER_RESTARTS.max` times per window.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_UNLOAD_IDLE_MS,
  AI_WORKER_QUEUE_MAX,
  AI_WORKER_READY_TIMEOUT_MS,
  AI_WORKER_RESTARTS,
} from '../../../src/content/ai.ts';
import { createAiWorker } from '../../../src/main/ai-host/worker-lifecycle.ts';
import type { WorkerToMain } from '../../../src/shared/ai-worker.ts';
import { FakeChild } from '../../fixtures/worker-child.ts';

const ABORT = { type: 'abort', id: 't1' } as const;

function harness() {
  const children: FakeChild[] = [];
  const messages: WorkerToMain[] = [];
  let lost = 0;
  const worker = createAiWorker({
    fork: () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    onMessage: (message) => messages.push(message),
    onLost: () => {
      lost++;
    },
    clock: () => Date.now(),
    log: () => undefined,
  });
  const child = (i: number): FakeChild => {
    const c = children[i];
    if (c === undefined) throw new Error(`no child #${String(i)}`);
    return c;
  };
  const ready = (i: number): void => {
    child(i).emit('message', { type: 'ready', uptimeMs: 5 });
  };
  return { worker, children, child, ready, messages, lost: () => lost };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createAiWorker', () => {
  it('forks nothing until the first message, then holds messages until ready', () => {
    const h = harness();
    expect(h.children).toHaveLength(0);
    expect(h.worker.running).toBe(false);
    expect(h.worker.post(ABORT)).toBe(true);
    expect(h.children).toHaveLength(1);
    expect(h.child(0).sent).toEqual([]);
    h.ready(0);
    expect(h.child(0).sent).toEqual([ABORT]);
    h.worker.post(ABORT);
    expect(h.child(0).sent).toHaveLength(2);
    expect(h.children).toHaveLength(1);
    // `ready` is the host's; the consumer gets the rest.
    h.child(0).emit('message', { type: 'probe-result', id: 'p', code: 'ok' });
    expect(h.messages).toEqual([{ type: 'probe-result', id: 'p', code: 'ok' }]);
  });

  it('ends after AI_UNLOAD_IDLE_MS with nothing holding it, and starts again on the next message', () => {
    const h = harness();
    h.worker.post(ABORT);
    h.ready(0);
    vi.advanceTimersByTime(AI_UNLOAD_IDLE_MS - 1);
    expect(h.child(0).killed).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.child(0).killed).toBe(1);
    expect(h.worker.running).toBe(false);
    expect(h.lost()).toBe(0);
    h.worker.post(ABORT);
    expect(h.children).toHaveLength(2);
  });

  it('is never ended while a turn runs or the chat window lives; the idle clock starts when the last hold goes', () => {
    const h = harness();
    h.worker.hold('window', true);
    h.worker.post(ABORT);
    h.ready(0);
    h.worker.hold('turn', true);
    vi.advanceTimersByTime(AI_UNLOAD_IDLE_MS * 3);
    expect(h.child(0).killed).toBe(0);
    h.worker.hold('turn', false);
    vi.advanceTimersByTime(AI_UNLOAD_IDLE_MS * 3);
    expect(h.child(0).killed).toBe(0);
    h.worker.hold('window', false);
    vi.advanceTimersByTime(AI_UNLOAD_IDLE_MS - 1);
    expect(h.child(0).killed).toBe(0);
    // A new hold in the meantime restarts the wait from its release.
    h.worker.hold('probe:1', true);
    vi.advanceTimersByTime(10);
    h.worker.hold('probe:1', false);
    vi.advanceTimersByTime(AI_UNLOAD_IDLE_MS - 1);
    expect(h.child(0).killed).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.child(0).killed).toBe(1);
  });

  it('a crash reports the loss and restarts on the next message, at most AI_WORKER_RESTARTS.max per window', () => {
    const h = harness();
    for (let i = 0; i <= AI_WORKER_RESTARTS.max; i += 1) {
      expect(h.worker.post(ABORT)).toBe(true);
      h.child(i).emit('exit', 1);
      expect(h.lost()).toBe(i + 1);
    }
    // The cap: one start plus `max` restarts in the window; the next is refused until old crashes leave it.
    expect(h.worker.post(ABORT)).toBe(false);
    expect(h.children).toHaveLength(AI_WORKER_RESTARTS.max + 1);
    vi.advanceTimersByTime(AI_WORKER_RESTARTS.windowMs);
    expect(h.worker.post(ABORT)).toBe(true);
    expect(h.children).toHaveLength(AI_WORKER_RESTARTS.max + 2);
  });

  it('messages held for a worker that crashed before ready are dropped, not sent to the next one', () => {
    const h = harness();
    h.worker.post(ABORT);
    h.child(0).emit('exit', 1);
    h.worker.post({ type: 'abort', id: 't2' });
    h.ready(1);
    expect(h.child(1).sent).toEqual([{ type: 'abort', id: 't2' }]);
  });

  it('a worker that never says ready within AI_WORKER_READY_TIMEOUT_MS is recycled: a loss, its messages dropped', () => {
    const h = harness();
    h.worker.hold('turn', true);
    h.worker.post(ABORT);
    vi.advanceTimersByTime(AI_WORKER_READY_TIMEOUT_MS - 1);
    expect(h.child(0).killed).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.child(0).killed).toBe(1);
    expect(h.lost()).toBe(1);
    expect(h.worker.running).toBe(false);
    // A worker that did say ready in time is never recycled by it.
    h.worker.post(ABORT);
    h.ready(1);
    vi.advanceTimersByTime(AI_WORKER_READY_TIMEOUT_MS);
    expect(h.child(1).killed).toBe(0);
    expect(h.child(1).sent).toEqual([ABORT]);
  });

  it('the pre-ready queue is bounded: a message beyond AI_WORKER_QUEUE_MAX is refused', () => {
    const h = harness();
    for (let i = 0; i < AI_WORKER_QUEUE_MAX; i += 1) expect(h.worker.post(ABORT)).toBe(true);
    expect(h.worker.post(ABORT)).toBe(false);
    h.ready(0);
    expect(h.child(0).sent).toHaveLength(AI_WORKER_QUEUE_MAX);
    expect(h.worker.post(ABORT)).toBe(true);
  });

  it('recycle ends a stuck worker, reports the loss and counts toward the cap', () => {
    const h = harness();
    h.worker.hold('turn', true);
    h.worker.post(ABORT);
    h.worker.recycle();
    expect(h.child(0).killed).toBe(1);
    expect(h.lost()).toBe(1);
    expect(h.worker.running).toBe(false);
    for (let i = 1; i <= AI_WORKER_RESTARTS.max; i += 1) {
      h.worker.post(ABORT);
      h.worker.recycle();
    }
    expect(h.worker.post(ABORT)).toBe(false);
  });

  it('a fork that throws refuses the message and counts as a loss', () => {
    let fail = true;
    const sent: unknown[] = [];
    const worker = createAiWorker({
      fork: () => {
        if (fail) throw new Error('spawn EPERM C:\path');
        const child = new FakeChild();
        child.postMessage = (m: unknown) => sent.push(m);
        return child;
      },
      onMessage: () => undefined,
      onLost: () => undefined,
      clock: () => Date.now(),
      log: () => undefined,
    });
    expect(worker.post(ABORT)).toBe(false);
    expect(worker.running).toBe(false);
    fail = false;
    expect(worker.post(ABORT)).toBe(true);
    expect(worker.running).toBe(true);
  });

  it('dispose ends the worker quietly and keeps it ended', () => {
    const h = harness();
    h.worker.post(ABORT);
    h.worker.dispose();
    expect(h.child(0).killed).toBe(1);
    expect(h.lost()).toBe(0);
    expect(h.worker.post(ABORT)).toBe(false);
    expect(h.children).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
