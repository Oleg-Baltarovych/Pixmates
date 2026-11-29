// Cell-rate gate (plan M1-22, M1-28), dependency-free so main and the stage renderer share one rule: main drops
// renderer input past it (`stage:input` pointer ≤ 30 Hz, the discrete kinds a few per second), and the stage throttles
// its own near-cursor samples with it so it never sends what main would drop.
import { MS_PER_S } from './motion.ts';

/**
 * Generic cell rate: on average `hz` per second, up to `burst` back to back (a tolerance of `burst − 1` gaps; a
 * fractional burst gives a fraction of a gap), so a sender at exactly `hz` with jitter loses nothing while a flood is
 * cut to the rate.
 */
export class RateGate {
  readonly #gapMs: number;
  readonly #toleranceMs: number;
  /** When the next sample is due at the steady rate. */
  #due = Number.NEGATIVE_INFINITY;
  #last = Number.NEGATIVE_INFINITY;

  constructor(hz: number, burst: number) {
    this.#gapMs = MS_PER_S / hz;
    this.#toleranceMs = (burst - 1) * this.#gapMs;
  }

  /** Whether a sample received at `now` passes (and counts against the rate). */
  pass(now: number): boolean {
    // The clock stepped back: start over rather than refuse every sample until it catches up.
    if (now < this.#last) this.#due = Number.NEGATIVE_INFINITY;
    this.#last = now;
    if (now < this.#due - this.#toleranceMs) return false;
    this.#due = Math.max(this.#due, now) + this.#gapMs;
    return true;
  }
}
