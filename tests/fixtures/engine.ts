// Engine test driver (plan M1-14): replays timed events through `step` the way main will (M1-22): one timer that
// delivers a `tick` at the `wakeAt` each step returns, before any later event. Returns the whole log.
import { step } from '../../src/core/behavior/engine.ts';
import type { CoreEvent, CoreState, Effect, EngineStep, PointerInput } from '../../src/core/types.ts';

export type Script = readonly (readonly [number, CoreEvent])[];

export interface Entry {
  readonly now: number;
  readonly event: CoreEvent;
  readonly result: EngineStep;
}

export interface Run {
  readonly state: CoreState;
  readonly wakeAt: number | null;
  /** The last `now` a step ran at (−∞ before the first). */
  readonly clock: number;
  readonly log: readonly Entry[];
  readonly effects: readonly Effect[];
}

export const TICK: CoreEvent = { type: 'tick' };

export const input = (value: PointerInput): CoreEvent => ({ type: 'input', input: value });

/** More ticks than this before one scripted event = the engine keeps scheduling the past (a stale `wakeAt`). */
const TICK_GUARD = 10_000;

/** The next scripted event for the state the run has reached (null = the script is over). */
export type NextEvent = (state: CoreState, clock: number) => readonly [number, CoreEvent] | null;

/**
 * Runs `script` from `start`: before each event at time t, every `wakeAt` ≤ t is served with a tick at that time (at the
 * last clock value if the deadline already passed), then the event; afterwards ticks are served up to `endAt`. The
 * first deadline is `start.wakeAt` (a fresh state is due at once). `onStep` sees every step (for invariants).
 */
export function drive(
  start: CoreState,
  script: Script,
  endAt?: number,
  onStep?: (entry: Entry, before: CoreState) => void,
): Run {
  return driveFrom({ state: start, wakeAt: start.wakeAt, clock: Number.NEGATIVE_INFINITY }, script, endAt, onStep);
}

/** `drive` carried on from where a run stopped (its state, scheduled `wakeAt` and clock); the log holds the new steps. */
export function driveFrom(
  from: Pick<Run, 'state' | 'wakeAt' | 'clock'>,
  script: Script | NextEvent,
  endAt?: number,
  onStep?: (entry: Entry, before: CoreState) => void,
): Run {
  let { state, wakeAt, clock } = from;
  const log: Entry[] = [];
  const apply = (now: number, event: CoreEvent): void => {
    const result = step(state, event, now);
    const entry = { now, event, result };
    onStep?.(entry, state);
    log.push(entry);
    state = result.state;
    wakeAt = result.wakeAt;
    clock = now;
  };
  const ticksUntil = (t: number): void => {
    for (let guard = 0; wakeAt !== null && wakeAt <= t; guard += 1) {
      if (guard > TICK_GUARD) throw new Error(`wakeAt stuck at ${String(wakeAt)} (clock ${String(clock)})`);
      apply(Math.max(wakeAt, clock), TICK);
    }
  };
  let index = 0;
  const next: NextEvent = typeof script === 'function' ? script : () => script[index++] ?? null;
  for (let item = next(state, clock); item !== null; item = next(state, clock)) {
    const [now, event] = item;
    ticksUntil(now);
    apply(now, event);
  }
  if (endAt !== undefined) ticksUntil(endAt);
  return { state, wakeAt, clock, log, effects: log.flatMap((entry) => entry.result.effects) };
}

/** The `Show` effects, in order. */
export const shows = (effects: readonly Effect[]): Extract<Effect, { type: 'Show' }>[] =>
  effects.flatMap((effect) => (effect.type === 'Show' ? [effect] : []));

export const shownAnims = (effects: readonly Effect[]): string[] => shows(effects).map((effect) => effect.anim);

/** Effects of one type, in order. */
export const effectsOf = <T extends Effect['type']>(effects: readonly Effect[], type: T): Extract<Effect, { type: T }>[] =>
  effects.filter((effect): effect is Extract<Effect, { type: T }> => effect.type === type);

type Walking = Extract<CoreState['behavior'], { kind: 'walk' }>;

/** Drives a fresh state (seed 7) until it walks; returns the walking state. */
export function findWalk(start: CoreState): { state: CoreState; behavior: Walking } {
  for (const seed of [7, 1, 2, 3, 4, 5, 6, 8, 9, 10]) {
    const run = drive({ ...start, rng: seed }, [], 120_000);
    for (const entry of run.log) {
      const { behavior } = entry.result.state;
      if (behavior.kind === 'walk') return { state: entry.result.state, behavior };
    }
  }
  throw new Error('no walk in 10 seeds');
}
