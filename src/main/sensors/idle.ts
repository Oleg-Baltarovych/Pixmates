// User-idle and power sensor (SPEC §4.1 sleep row, plan M1-21): polls the system idle time at the cadence
// `SetSensing.idle` asks for and reports session lock / unlock and suspend / resume. Electron's `powerMonitor` sits
// behind `PowerBinding` (a fake in tests); this module owns the cadence, the seconds → ms conversion and the event
// names the core takes (`user-idle{idleMs}`, `power{state}`). `resume` / `unlock` also poll in the next timer turn.
import { IDLE_POLL_MS } from '../../content/idle.ts';
import type { PowerState, SensingRate } from '../../core/types.ts';

/** The `powerMonitor` events the sensor listens to, with the core `PowerState` each one reports. */
export const POWER_EVENTS = [
  ['lock-screen', 'lock'],
  ['unlock-screen', 'unlock'],
  ['suspend', 'suspend'],
  ['resume', 'resume'],
] as const satisfies readonly (readonly [string, PowerState])[];

export type PowerEventName = (typeof POWER_EVENTS)[number][0];

/**
 * Events after which the user may be back: the sensor polls at once, so a pre-suspend / pre-lock idle time cannot
 * keep demanding sleep for up to a poll period (the core only clears `away` on these).
 */
const POLL_AFTER: ReadonlySet<PowerState> = new Set<PowerState>(['resume', 'unlock']);

/** The part of Electron's `powerMonitor` the sensor uses (`powerMonitor` itself satisfies it; test in `idle-sensor`). */
export interface PowerBinding {
  /** Seconds since the last user input (`GetLastInputInfo`). */
  getSystemIdleTime(): number;
  on(event: PowerEventName, listener: () => void): unknown;
  removeListener(event: PowerEventName, listener: () => void): unknown;
}

export interface IdleSensorDeps {
  /** `powerMonitor`; only usable after app `ready`, so the sensor is created then. */
  readonly monitor: PowerBinding;
  /** A poll result, ms since the last input (finite, 0 … `MAX_SAFE_INTEGER`). Called from a timer, never re-entrantly. */
  readonly onIdle: (idleMs: number) => void;
  readonly onPower: (state: PowerState) => void;
  /** One line per failure kind, no system data. Default `console.warn`. */
  readonly warn?: (message: string) => void;
}

const MS_PER_S = 1_000;

export class IdleSensor {
  readonly #deps: IdleSensorDeps;
  readonly #warn: (message: string) => void;
  /** Failure kinds already warned about (once per sensor). */
  readonly #warned = new Set<string>();
  #rate: SensingRate = 'off';
  #disposed = false;
  #timer: NodeJS.Timeout | undefined;
  /** The listeners added to the monitor (empty while off), kept to remove exactly these. */
  #listeners: readonly (readonly [PowerEventName, () => void])[] = [];

  constructor(deps: IdleSensorDeps) {
    this.#deps = deps;
    this.#warn =
      deps.warn ??
      ((message) => {
        console.warn(message);
      });
  }

  /**
   * The cadence of `SetSensing.idle` (`off` only before the first `SetSensing` and on quit: no timer, no listener).
   * Turning on adds the power listeners and polls in the next timer turn; `slow` → `fast` also polls in the next
   * timer turn (a sleeper must not wait out a slow period, plan M1-11 review); `fast` → `slow` moves the pending poll
   * a slow period out.
   */
  setRate(rate: SensingRate): void {
    if (this.#disposed || rate === this.#rate) return;
    const was = this.#rate;
    this.#rate = rate;
    if (rate === 'off') {
      this.#stop();
      return;
    }
    if (was === 'off') this.#listen();
    this.#schedule(rate === 'fast' || was === 'off' ? 0 : IDLE_POLL_MS[rate]);
  }

  /** Quit: removes the listeners, clears the timer. Idempotent; the sensor stays off, even if a removal throws. */
  dispose(): void {
    this.#disposed = true;
    this.#rate = 'off';
    this.#stop();
  }

  #stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const listeners = this.#listeners;
    this.#listeners = [];
    for (const [event, listener] of listeners) {
      try {
        this.#deps.monitor.removeListener(event, listener);
      } catch (error) {
        // The listener checks the rate first, so a stuck one stays silent.
        this.#warnOnce('remove', `[idle] removing a power listener failed: ${errorName(error)}`);
      }
    }
  }

  #listen(): void {
    const added: (readonly [PowerEventName, () => void])[] = [];
    for (const [event, state] of POWER_EVENTS) {
      const listener = (): void => {
        this.#onPower(state);
      };
      try {
        this.#deps.monitor.on(event, listener);
        added.push([event, listener]);
      } catch (error) {
        // Not kept: only listeners the monitor accepted are removed later.
        this.#warnOnce('listen', `[idle] power events unavailable: ${errorName(error)}`);
      }
    }
    this.#listeners = added;
  }

  #onPower(state: PowerState): void {
    // Runs inside the emitter: never throw into it.
    if (this.#rate === 'off') return;
    try {
      this.#deps.onPower(state);
    } catch (error) {
      this.#warnOnce('power-consumer', `[idle] power consumer failed: ${errorName(error)}`);
    }
    // Re-read: the consumer may have turned the sensor off (TS keeps the narrowing from above, hence the call).
    if (POLL_AFTER.has(state) && this.#isOn()) this.#schedule(0);
  }

  #isOn(): boolean {
    return this.#rate !== 'off';
  }

  /** The one poll, `delayMs` from now (replaces a pending one: there is only ever one timer). */
  #schedule(delayMs: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#poll();
    }, delayMs);
  }

  #poll(): void {
    const rate = this.#rate;
    if (rate === 'off') return;
    // The next poll first: a throwing consumer must not stop the cadence.
    this.#schedule(IDLE_POLL_MS[rate]);
    const idleMs = this.#read();
    if (idleMs === undefined) return;
    try {
      this.#deps.onIdle(idleMs);
    } catch (error) {
      this.#warnOnce('idle-consumer', `[idle] idle consumer failed: ${errorName(error)}`);
    }
  }

  /** The idle time in ms, or undefined (warned once) when the call throws or answers no usable number. */
  #read(): number | undefined {
    let seconds: unknown;
    try {
      seconds = this.#deps.monitor.getSystemIdleTime();
    } catch (error) {
      this.#warnOnce('read', `[idle] reading the idle time failed: ${errorName(error)}`);
      return undefined;
    }
    // Typed `number`, checked anyway (a native binding); same range as core `checkEvent` `user-idle`.
    if (typeof seconds === 'number') {
      const idleMs = seconds * MS_PER_S;
      if (Number.isFinite(idleMs) && idleMs >= 0 && idleMs <= Number.MAX_SAFE_INTEGER) return idleMs;
    }
    this.#warnOnce('value', '[idle] unusable idle time; report skipped');
    return undefined;
  }

  #warnOnce(kind: string, message: string): void {
    if (this.#warned.has(kind)) return;
    this.#warned.add(kind);
    this.#warn(message);
  }
}

/** An error's kind for a log line (never its message: it could carry system text). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
