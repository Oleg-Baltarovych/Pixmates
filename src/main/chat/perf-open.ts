// `--perf-ai-load` (M2-20, D-41): the AI-loaded state is the chat bubble open with its worker loaded, so the perf run
// opens the bubble as the hotkey would (no turn, no key read, no request) and logs its first show. The stage may still
// be loading its character at startup, so the open is retried until the session is open. `--perf-ai-unload` (M2-28)
// opens it the same way, so the lines carry a mode-neutral `perf-chat` prefix (`tools/lib/perf-args.ts` parses them).

/** How often the open is retried while the stage is not ready yet. */
export const PERF_CHAT_OPEN_RETRY_MS = 500;
/** Retries before giving up (30 s: inside the perf warm-up). */
export const PERF_CHAT_OPEN_TRIES = 60;

/** The lines this logs (fixed text; the show time is a whole number). */
export const PERF_CHAT_LOG = {
  notOpened: '[ai] perf-chat: bubble not opened',
  firstShow: (ms: number): string => `[ai] perf-chat: bubble first show ${ms.toFixed(0)} ms (open → ready-to-show)`,
} as const;

export interface PerfChatOpenDeps {
  /** `ChatController.open` (the hotkey path). */
  readonly open: () => void;
  readonly isOpen: () => boolean;
  /** Monotonic ms (`performance.now()`). */
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface PerfChatOpen {
  /** The bubble's first `ready-to-show`: logs open → first show once. */
  readonly shown: () => void;
  readonly dispose: () => void;
}

export function startPerfChatOpen({ open, isOpen, now, log }: PerfChatOpenDeps): PerfChatOpen {
  let openedAt: number | undefined;
  let logged = false;
  let tries = 0;
  const attempt = (): boolean => {
    tries++;
    const at = now();
    open();
    if (isOpen()) {
      openedAt = at;
      return true;
    }
    if (tries >= PERF_CHAT_OPEN_TRIES) {
      log(PERF_CHAT_LOG.notOpened);
      return true;
    }
    return false;
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  if (!attempt()) {
    timer = setInterval(() => {
      if (attempt()) {
        clearInterval(timer);
        timer = undefined;
      }
    }, PERF_CHAT_OPEN_RETRY_MS);
  }
  return {
    shown: () => {
      if (logged || openedAt === undefined) return;
      logged = true;
      log(PERF_CHAT_LOG.firstShow(now() - openedAt));
    },
    dispose: () => {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
