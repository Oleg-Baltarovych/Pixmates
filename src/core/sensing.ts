// Sensor cadence the core asks main for (SPEC §4.2, plan M1 Main): `SetSensing`. Shared by sleep / hidden
// (`core/sleep.ts`) and the character switch (`core/switch.ts`), which both leave states with sensing off.
import { rowOf } from './behavior/priorities.ts';
import type { CoreState, Effect, SensingRate } from './types.ts';

export interface Sensing {
  readonly desktop: SensingRate;
  readonly idle: Exclude<SensingRate, 'off'>;
}

/**
 * Sensor cadence for the state: desktop sensing off while asleep, hidden or on the desktop-only layer, fast while
 * dragged / flung or standing on a window (it must fall within 250 ms when the window moves), slow on the floor; idle
 * polling fast only while asleep (to wake promptly).
 */
export function sensingOf({ behavior, pos, world }: CoreState): Sensing {
  if (behavior.kind === 'sleep') return { desktop: 'off', idle: 'fast' };
  if (behavior.kind === 'hidden' || world.layer === 'desktop') return { desktop: 'off', idle: 'slow' };
  const fast = rowOf(behavior) === 'drag' || pos.surface.kind === 'window_top';
  return { desktop: fast ? 'fast' : 'slow', idle: 'slow' };
}

export const sensingEffect = (state: CoreState): Effect => ({ type: 'SetSensing', ...sensingOf(state) });

/** `SetSensing` for `after` when its cadence differs from `before`'s, else nothing. */
export function sensingChange(before: CoreState, after: CoreState): readonly Effect[] {
  const was = sensingOf(before);
  const now = sensingOf(after);
  return was.desktop === now.desktop && was.idle === now.idle ? [] : [sensingEffect(after)];
}
