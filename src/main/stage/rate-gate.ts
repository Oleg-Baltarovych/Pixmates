// A rate limit for renderer-sent samples (plan M1-22: `stage:input` pointer samples ≤ 30 Hz per sender, dropped in
// main before the core). Generic cell rate: on average `hz` per second, up to `burst` back to back, so a sender at
// exactly `hz` with IPC jitter loses nothing while a flood is cut to the rate.
const MS_PER_S = 1_000;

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
