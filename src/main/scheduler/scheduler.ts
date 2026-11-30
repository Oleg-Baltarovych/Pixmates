// Main's one wake timer (SPEC §3 Scheduler, §4.1 D-27 F2, plan M1-22): the core returns `EngineStep.wakeAt`; this
// timer delivers a `tick` then, at most 10 Hz (`WAKE_MIN_GAP_MS`), and keeps no timer while nothing is due.
import { WAKE_EARLY_FIRE_MS, WAKE_MIN_GAP_MS } from '../../content/behavior.ts';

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
  /** The deadline the pending timer serves (meaningful only while `#timer` is set). */
  #at = Number.NaN;
  /** When the timer last fired (−∞ before the first): the next fire waits `WAKE_MIN_GAP_MS` from it. */
  #firedAt = Number.NEGATIVE_INFINITY;
  #disposed = false;

  constructor(deps: WakeSchedulerDeps) {
    this.#deps = deps;
  }

  /**
   * Replaces the pending deadline (null = none, no timer). A deadline already passed fires in the next timer turn,
   * never inside the caller's step. The same deadline as the pending one keeps its timer (pointer steps run at up to
   * the input rate and mostly leave `wakeAt` as it was).
   */
  schedule(at: number | null): void {
    if (this.#timer !== undefined && at === this.#at) return;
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
    const armedAt = this.#deps.now();
    // A last fire "in the future" = the clock stepped back since: the gap counts from now, not over the step.
    if (this.#firedAt > armedAt) this.#firedAt = Number.NEGATIVE_INFINITY;
    const fireAt = Math.max(at, this.#firedAt + WAKE_MIN_GAP_MS);
    const wanted = Math.max(fireAt - armedAt, 0);
    const clamped = wanted > TIMER_MAX_MS;
    this.#at = at;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        const now = this.#deps.now();
        // Not due yet: wait on only when the delay was cut to the timer range or the timer fired a tick early. A
        // deadline still further off means the wall clock stepped back: step now, and the core re-bases (M1-14).
        if (now < at && (clamped || at - now <= WAKE_EARLY_FIRE_MS)) {
          this.#arm(at);
          return;
        }
        this.#firedAt = now;
        this.#deps.onDue();
      },
      clamped ? TIMER_MAX_MS : wanted,
    );
  }
}
