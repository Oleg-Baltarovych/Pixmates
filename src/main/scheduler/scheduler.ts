// Main's one wake timer (SPEC §3 Scheduler, §4.1 D-27 F2, plan M1-22): the core returns `EngineStep.wakeAt`; this
// timer delivers a `tick` then, at most 10 Hz (`WAKE_MIN_GAP_MS`), and keeps no timer while nothing is due.
import { WAKE_MIN_GAP_MS } from '../../content/behavior.ts';

export interface WakeSchedulerDeps {
  /** Main's clock (`Date.now()`), the one the core's deadlines use. */
  readonly now: () => number;
  /** The deadline came due: step the core with a `tick` (and schedule its next `wakeAt`). */
  readonly onDue: () => void;
}

/** setTimeout's largest delay (2^31 − 1 ms ≈ 24.8 days); a farther deadline re-arms on the way. */
const TIMER_MAX_MS = 2 ** 31 - 1;

export class WakeScheduler {
  readonly #deps: WakeSchedulerDeps;
  #timer: NodeJS.Timeout | undefined;
  /** When the timer last fired (−∞ before the first): the next fire waits `WAKE_MIN_GAP_MS` from it. */
  #firedAt = Number.NEGATIVE_INFINITY;
  #disposed = false;

  constructor(deps: WakeSchedulerDeps) {
    this.#deps = deps;
  }

  /**
   * Replaces the pending deadline (null = none, no timer). A deadline already passed fires in the next timer turn,
   * never inside the caller's step.
   */
  schedule(at: number | null): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#disposed || at === null) return;
    this.#arm(at);
  }

  /** Quit: clears the timer; later schedules are ignored. Idempotent. */
  dispose(): void {
    this.#disposed = true;
    this.schedule(null);
  }

  #arm(at: number): void {
    const fireAt = Math.max(at, this.#firedAt + WAKE_MIN_GAP_MS);
    const delay = Math.min(Math.max(fireAt - this.#deps.now(), 0), TIMER_MAX_MS);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const now = this.#deps.now();
      // A deadline past the timer range (or a clock that ran slow): not due yet, wait on.
      if (now < at) {
        this.#arm(at);
        return;
      }
      this.#firedAt = now;
      this.#deps.onDue();
    }, delay);
  }
}
