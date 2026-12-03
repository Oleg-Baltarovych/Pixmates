// `--perf-ai-unload` (M2-28, D-41, D-46): the unload check of `pnpm perf --ai-unload`. The AI-loaded state is reached
// through the chat's own worker lifecycle (`worker-lifecycle.ts`: the bubble open — `chat/perf-open.ts` — and a
// `perf-load` message, so the providers are built, no turn, key or request); after `PERF_AI_UNLOAD_SHOW_MS` the bubble
// is closed as its close button would, and the product timers do the rest (`CHAT_KEEP_HIDDEN_MS` destroys the hidden
// window, which releases the worker's hold; `AI_UNLOAD_IDLE_MS` later it unloads). Each step is logged once, so the
// perf tool can split its samples into shown / hidden / window gone / unloaded. A production switch nothing in the
// product sets, like `--perf-ai-load`.

/** `--perf-ai-unload` (exact switch, no value). */
export const perfAiUnloadArg = (argv: readonly string[]): boolean => argv.includes('--perf-ai-unload');

/** How long the bubble stays shown (with the worker loaded) before the check closes it: 60 s past the 30 s warm-up. */
export const PERF_AI_UNLOAD_SHOW_MS = 90_000;
/** How often, after the close, the window and the worker are looked at. */
export const PERF_AI_UNLOAD_POLL_MS = 1_000;

const LOG = {
  notStarted: '[ai] perf-ai-unload: worker not started',
  closed: '[ai] perf-ai-unload: bubble closed',
  windowGone: '[ai] perf-ai-unload: chat window destroyed',
  unloaded: '[ai] perf-ai-unload: worker unloaded',
} as const;

export interface PerfAiUnloadDeps {
  /** Posts `perf-load` through the chat's worker (`AiWorker.post`, which forks it); false when it was refused. */
  readonly load: () => boolean;
  /** `ChatController.close` (the bubble's close button). */
  readonly close: () => void;
  /** Whether the chat window still exists (hidden or shown). */
  readonly chatWindow: () => boolean;
  /** `AiWorker.running`. */
  readonly workerRunning: () => boolean;
  readonly log: (line: string) => void;
}

export function startPerfAiUnload({ load, close, chatWindow, workerRunning, log }: PerfAiUnloadDeps): {
  dispose: () => void;
} {
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const stopPoll = (): void => {
    clearInterval(poll);
    poll = undefined;
  };
  if (!load()) {
    log(LOG.notStarted);
    return { dispose: () => undefined };
  }
  showTimer = setTimeout(() => {
    showTimer = undefined;
    close();
    log(LOG.closed);
    let windowGone = false;
    poll = setInterval(() => {
      if (!windowGone && !chatWindow()) {
        windowGone = true;
        log(LOG.windowGone);
      }
      if (!workerRunning()) {
        log(LOG.unloaded);
        stopPoll();
      }
    }, PERF_AI_UNLOAD_POLL_MS);
  }, PERF_AI_UNLOAD_SHOW_MS);
  return {
    dispose: () => {
      clearTimeout(showTimer);
      showTimer = undefined;
      stopPoll();
    },
  };
}
