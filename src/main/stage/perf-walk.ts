// `pnpm perf --walk` (plan M1-34, ADR 007 obligation: compat-mode walk CPU): the packaged app started with
// `--perf-walk` keeps its character crossing its surface, so a walk can be measured for minutes instead of a few
// seconds between idle activities. Main checks every `PERF_WALK_CHECK_MS` and, when the character rests, runs the
// core's own `startTravel` toward the farther end through `StageController.runCore`; the walk itself is the core's.
// A measurement switch only: nothing in the product sets it, it reads no input and it changes nothing without the flag.
import { startTravel, surfaceSpan } from '../../core/travel.ts';
import type { CoreState, StepResult } from '../../core/types.ts';

/** How often a resting character is sent on its next crossing, ms (a gap of at most this between walks). */
export const PERF_WALK_CHECK_MS = 500;

/** `--perf-walk` (exact switch, no value) given to the app. */
export const perfWalkArg = (argv: readonly string[]): boolean => argv.includes('--perf-walk');

/**
 * A resting character starts a travel to the farther end of its surface; any other state, and any state while a
 * switch is pending (its leave walk is the core's), is left as it is.
 */
export function perfWalkStep(state: CoreState, now: number): StepResult {
  const { kind } = state.behavior;
  if (state.switching !== null) return { state, effects: [] };
  if (kind !== 'idle' && kind !== 'activity' && kind !== 'sit_edge') return { state, effects: [] };
  const span = surfaceSpan(state.pos.surface, state.world);
  const target = state.pos.x < (span.left + span.right) / 2 ? span.right : span.left;
  return startTravel(state, target, now);
}
