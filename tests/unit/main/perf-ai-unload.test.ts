// M2-28 (D-41, D-46): `--perf-ai-unload` loads the chat's own worker, closes the bubble after a fixed show and then
// leaves the product timers to destroy the window and unload the worker, logging each step once so `pnpm perf
// --ai-unload` can split its samples. A step out of order, user activity or a failed close is logged as a failure and
// never as an unload. Both AI perf switches are honoured only with a temp profile (`--user-data-dir`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PERF_AI_UNLOAD_LOG,
  PERF_AI_UNLOAD_POLL_MS,
  PERF_AI_UNLOAD_SHOW_MS,
  perfAiUnloadArg,
  startPerfAiUnload,
} from '../../../src/main/ai-host/perf-unload.ts';
import { PERF_SWITCH_IGNORED, perfAiSwitch } from '../../../src/main/ai-host/perf-switch.ts';

function harness(loads = true) {
  const state = { window: true, worker: false, closes: 0, loadCalls: 0, active: false, closeThrows: false };
  const logs: string[] = [];
  const run = startPerfAiUnload({
    load: () => {
      state.loadCalls++;
      state.worker = loads;
      return loads;
    },
    close: () => {
      state.closes++;
      if (state.closeThrows) throw new Error('window gone wrong');
    },
    chatWindow: () => state.window,
    workerRunning: () => state.worker,
    userActivity: () => state.active,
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

describe('perfAiSwitch (temp-profile gate)', () => {
  it('honours --perf-ai-load / --perf-ai-unload only with a temp profile; --perf-ai-load wins over both', () => {
    expect(perfAiSwitch(['x', '--perf-ai-load'], true)).toBe('load');
    expect(perfAiSwitch(['x', '--perf-ai-unload'], true)).toBe('unload');
    expect(perfAiSwitch(['x', '--perf-ai-load', '--perf-ai-unload'], true)).toBe('load');
    expect(perfAiSwitch(['x'], true)).toBe('off');
  });
  it('without --user-data-dir either switch is ignored (a fixed log line), and no switch is just off', () => {
    expect(perfAiSwitch(['x', '--perf-ai-load'], false)).toBe('ignored');
    expect(perfAiSwitch(['x', '--perf-ai-unload'], false)).toBe('ignored');
    expect(perfAiSwitch(['x', '--perf-ai-unload=1'], false)).toBe('off');
    expect(PERF_SWITCH_IGNORED).toBe('[ai] perf switch ignored: no --user-data-dir');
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
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.closed]);

    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS * 5);
    expect(h.logs).toHaveLength(1);
    h.state.window = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS);
    expect(h.logs.at(-1)).toBe(PERF_AI_UNLOAD_LOG.windowGone);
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

  it('a worker that stops while the window still exists is lost, never «unloaded»', () => {
    const h = harness();
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    h.state.worker = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS);
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.closed, PERF_AI_UNLOAD_LOG.lostBeforeWindowGone]);
    // The window going later changes nothing: the run is over.
    h.state.window = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS * 5);
    expect(h.logs).not.toContain(PERF_AI_UNLOAD_LOG.unloaded);
    expect(h.logs).not.toContain(PERF_AI_UNLOAD_LOG.windowGone);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('window and worker gone in the same poll: the worker was lost, not unloaded', () => {
    const h = harness();
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    h.state.window = false;
    h.state.worker = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS);
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.closed, PERF_AI_UNLOAD_LOG.lostBeforeWindowGone]);
  });

  it('a worker already gone at the close is logged as lost before close, with no «closed» mark', () => {
    const h = harness();
    h.state.worker = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.lostBeforeClose]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('user activity during the show aborts: no automatic close, nothing more is logged', () => {
    const h = harness();
    h.state.active = true;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    expect(h.state.closes).toBe(0);
    expect(h.logs).toEqual(['[ai] perf-ai-unload: user activity, aborted']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a close that throws is logged, ends the run and claims no step', () => {
    const h = harness();
    h.state.closeThrows = true;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_SHOW_MS);
    expect(h.state.closes).toBe(1);
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.closeFailed]);
    h.state.window = false;
    h.state.worker = false;
    vi.advanceTimersByTime(PERF_AI_UNLOAD_POLL_MS * 5);
    expect(h.logs).toEqual([PERF_AI_UNLOAD_LOG.closeFailed]);
    expect(vi.getTimerCount()).toBe(0);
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
