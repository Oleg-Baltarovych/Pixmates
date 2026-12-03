// M2-28 (D-41, D-46): `--perf-ai-unload` loads the chat's own worker, closes the bubble after a fixed show and then
// leaves the product timers to destroy the window and unload the worker, logging each step once so `pnpm perf
// --ai-unload` can split its samples.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PERF_AI_UNLOAD_POLL_MS,
  PERF_AI_UNLOAD_SHOW_MS,
  perfAiUnloadArg,
  startPerfAiUnload,
} from '../../../src/main/ai-host/perf-unload.ts';

function harness(loads = true) {
  const state = { window: true, worker: false, closes: 0, loadCalls: 0 };
  const logs: string[] = [];
  const run = startPerfAiUnload({
    load: () => {
      state.loadCalls++;
      state.worker = loads;
      return loads;
    },
    close: () => {
      state.closes++;
    },
    chatWindow: () => state.window,
    workerRunning: () => state.worker,
    log: (line) => logs.push(line),
  });
  return { run, logs, state };
}

describe('perfAiUnloadArg', () => {
  it('is the exact switch only', () => {
    expect(perfAiUnloadArg(['x', '--perf-ai-unload'])).toBe(true);
    expect(perfAiUnloadArg(['--perf-ai-unload=1', '--perf-ai-load'])).toBe(false);
  });
});

describe('startPerfAiUnload', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads at once, closes the bubble after the show, then logs window destroyed and worker unloaded in order', () => {
    const h = harness();
    expect(h.state.loadCalls).toBe(1);
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS - 1);
    expect(h.state.closes).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.state.closes).toBe(1);
    expect(h.logs).toEqual(['[ai] perf-ai-unload: bubble closed']);

    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS * 5);
    expect(h.logs).toHaveLength(1);
    h.state.window = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS);
    expect(h.logs.at(-1)).toBe('[ai] perf-ai-unload: chat window destroyed');
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS * 5);
    expect(h.logs).toHaveLength(2);
    h.state.worker = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS);
    expect(h.logs).toEqual([
      '[ai] perf-ai-unload: bubble closed',
      '[ai] perf-ai-unload: chat window destroyed',
      '[ai] perf-ai-unload: worker unloaded',
    ]);
    // Done: no more polling, no repeated lines, no second close.
    expect(vi.getTimerCount()).toBe(0);
    expect(h.state.closes).toBe(1);
  });

  it('a worker that never started is logged, and no unload is claimed', () => {
    const h = harness(false);
    expect(h.logs).toEqual(['[ai] perf-ai-unload: worker not started']);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS * 2);
    expect(h.state.closes).toBe(0);
  });

  it('dispose (quit) clears every timer before and after the close', () => {
    const early = harness();
    early.run.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    expect(early.state.closes).toBe(0);

    const late = harness();
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    late.run.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
