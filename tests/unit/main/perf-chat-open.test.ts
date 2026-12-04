// M2-20 (D-41): `--perf-ai-load` (and `--perf-ai-unload`, M2-28) open the chat bubble as the hotkey would, retrying
// while the stage is not ready, and log the open → first show once under a mode-neutral `[ai] perf-chat:` prefix.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERF_CHAT_OPEN_RETRY_MS, PERF_CHAT_OPEN_TRIES, startPerfChatOpen } from '../../../src/main/chat/perf-open.ts';

function harness(readyAfterOpens: number) {
  let t = 100;
  let opens = 0;
  const logs: string[] = [];
  const run = startPerfChatOpen({
    open: () => {
      opens++;
    },
    isOpen: () => opens >= readyAfterOpens,
    now: () => t,
    log: (line) => logs.push(line),
  });
  return {
    run,
    logs,
    opens: () => opens,
    at: (ms: number) => {
      t = ms;
    },
  };
}

describe('startPerfChatOpen', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens at once when it can and logs the first show once', () => {
    const h = harness(1);
    expect(h.opens()).toBe(1);
    h.at(340);
    h.run.shown();
    h.run.shown();
    expect(h.logs).toEqual(['[ai] perf-chat: bubble first show 240 ms (open → ready-to-show)']);
    vi.advanceTimersByTime(PERF_CHAT_OPEN_RETRY_MS * 5);
    expect(h.opens()).toBe(1);
  });

  it('retries while the stage is not ready, times the show from the open that took', () => {
    const h = harness(3);
    expect(h.opens()).toBe(1);
    h.run.shown();
    expect(h.logs).toEqual([]);
    h.at(1100);
    vi.advanceTimersByTime(PERF_CHAT_OPEN_RETRY_MS * 2);
    expect(h.opens()).toBe(3);
    vi.advanceTimersByTime(PERF_CHAT_OPEN_RETRY_MS * 4);
    expect(h.opens()).toBe(3);
    h.at(1300);
    h.run.shown();
    expect(h.logs).toEqual(['[ai] perf-chat: bubble first show 200 ms (open → ready-to-show)']);
  });

  it('gives up after the last try and says so', () => {
    const h = harness(Number.POSITIVE_INFINITY);
    vi.advanceTimersByTime(PERF_CHAT_OPEN_RETRY_MS * PERF_CHAT_OPEN_TRIES * 2);
    expect(h.opens()).toBe(PERF_CHAT_OPEN_TRIES);
    expect(h.logs).toEqual(['[ai] perf-chat: bubble not opened']);
  });

  it('dispose stops the retries', () => {
    const h = harness(Number.POSITIVE_INFINITY);
    h.run.dispose();
    vi.advanceTimersByTime(PERF_CHAT_OPEN_RETRY_MS * 10);
    expect(h.opens()).toBe(1);
  });
});
