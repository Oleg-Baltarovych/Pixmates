// Rate limits for renderer-sent input (plan M1-22 + its security review): `stage:input` pointer samples ≤ 30 Hz and
// the discrete kinds a few per second per sender, `stage:hit` ≤ 30 Hz with the latest always delivered, dropped in
// main before the core. `RateGate` (`shared/rate-gate.ts`) is the cell rate; `LatestGate` holds the newest state
// report past it.
import { RateGate } from '../../shared/rate-gate.ts';

const MS_PER_S = 1_000;

export interface LatestGateOptions<T> {
  readonly hz: number;
  readonly burst: number;
  /** Main's clock. */
  readonly now: () => number;
  readonly deliver: (value: T) => void;
}

/**
 * A `RateGate` for state reports (`stage:hit`, security review M1-22): a value past the gate is held, not dropped,
 * and the newest held value is delivered once the gate opens. Only the latest matters for a state, so a flood is cut
 * to the rate while the last report always lands (a dropped "not over the character" would leave the stage capturing
 * the mouse). Values are never delivered out of order: while one is held, newer ones replace it.
 */
export class LatestGate<T> {
  readonly #options: LatestGateOptions<T>;
  readonly #gate: RateGate;
  readonly #gapMs: number;
  #held: { readonly value: T } | undefined;
  #timer: NodeJS.Timeout | undefined;
  #disposed = false;

  constructor(options: LatestGateOptions<T>) {
    this.#options = options;
    this.#gate = new RateGate(options.hz, options.burst);
    this.#gapMs = MS_PER_S / options.hz;
  }

  offer(value: T): void {
    if (this.#disposed) return;
    if (this.#timer === undefined && this.#gate.pass(this.#options.now())) {
      this.#options.deliver(value);
      return;
    }
    this.#held = { value };
    this.#timer ??= setTimeout(() => {
      this.#release();
    }, this.#gapMs);
  }

  /** Quit: a held value is dropped, no timer is left. */
  dispose(): void {
    this.#disposed = true;
    this.#held = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #release(): void {
    this.#timer = undefined;
    const held = this.#held;
    if (!held) return;
    if (!this.#gate.pass(this.#options.now())) {
      this.#timer = setTimeout(() => {
        this.#release();
      }, this.#gapMs);
      return;
    }
    this.#held = undefined;
    this.#options.deliver(held.value);
  }
}
