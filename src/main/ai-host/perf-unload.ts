// `--perf-ai-unload` (M2-28, D-41, D-46): the unload check of `pnpm perf --ai-unload`. The AI-loaded state is reached
// through the chat's own worker lifecycle (`worker-lifecycle.ts`: the bubble open — `chat/perf-open.ts` — and a
// `perf-load` message, so the providers are built, no turn, key or request); after `PERF_AI_UNLOAD_SHOW_MS` the bubble
// is closed as its close button would, and the product timers do the rest (`CHAT_KEEP_HIDDEN_MS` destroys the hidden
// window, which releases the worker's hold; `AI_UNLOAD_IDLE_MS` later it unloads). Each step is logged once, so the
// perf tool can split its samples into shown / hidden / window gone / unloaded; a step out of order (the worker gone
// before the window), user activity during the show or a failed close is logged as a failure instead, and the perf
// tool fails the run. A production switch nothing in the product sets, honoured only with a temp profile
// (`perf-switch.ts`), like `--perf-ai-load`.

/** `--perf-ai-unload` (exact switch, no value). */
export const perfAiUnloadArg = (argv: readonly string[]): boolean => argv.includes('--perf-ai-unload');

/**
 * How long the bubble stays shown (with the worker loaded) before the check closes it, from the switch's start. With
 * `pnpm perf`'s default 30 s warm-up that leaves 60 s of shown samples; the tool refuses a warm-up that reaches it.
 */
export const PERF_AI_UNLOAD_SHOW_MS = 90_000;
/** How often, after the close, the window and the worker are looked at. */
export const PERF_AI_UNLOAD_POLL_MS = 1_000;

/** The lines this logs (fixed text). The marks: `closed`, `windowGone`, `unloaded`; every other line is a failure. */
export const PERF_AI_UNLOAD_LOG = {
  notStarted: '[ai] perf-ai-unload: worker not started',
  closed: '[ai] perf-ai-unload: bubble closed',
  windowGone: '[ai] perf-ai-unload: chat window destroyed',
  unloaded: '[ai] perf-ai-unload: worker unloaded',
  userActivity: '[ai] perf-ai-unload: user activity, aborted',
  closeFailed: '[ai] perf-ai-unload: close failed',
  lostBeforeClose: '[ai] perf-ai-unload: worker lost before close',
  lostBeforeWindowGone: '[ai] perf-ai-unload: worker lost before the chat window was destroyed',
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
  /** Someone used the bubble during the show (a turn asked for, or the bubble closed): the check must not close it. */
  readonly userActivity: () => boolean;
  readonly log: (line: string) => void;
}

export function startPerfAiUnload({ load, close, chatWindow, workerRunning, userActivity, log }: PerfAiUnloadDeps): {
  dispose: () => void;
} {
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const stopPoll = (): void => {
    clearInterval(poll);
    poll = undefined;
  };
  if (!load()) {
    log(PERF_AI_UNLOAD_LOG.notStarted);
    return { dispose: () => undefined };
  }
  showTimer = setTimeout(() => {
    showTimer = undefined;
    if (userActivity()) {
      log(PERF_AI_UNLOAD_LOG.userActivity);
      return;
    }
    if (!workerRunning()) {
      log(PERF_AI_UNLOAD_LOG.lostBeforeClose);
      return;
    }
    try {
      close();
    } catch {
      log(PERF_AI_UNLOAD_LOG.closeFailed);
      return;
    }
    log(PERF_AI_UNLOAD_LOG.closed);
    let windowGone = false;
    poll = setInterval(() => {
      if (!windowGone) {
        // The worker is held while the window exists: stopping now (or in the same poll) is a crash, not the unload.
        if (!workerRunning()) {
          log(PERF_AI_UNLOAD_LOG.lostBeforeWindowGone);
          stopPoll();
        } else if (!chatWindow()) {
          windowGone = true;
          log(PERF_AI_UNLOAD_LOG.windowGone);
        }
        return;
      }
      if (!workerRunning()) {
        log(PERF_AI_UNLOAD_LOG.unloaded);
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
