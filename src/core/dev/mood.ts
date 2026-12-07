// Dev mood (plan M4 Design → Core, M4-04; SPEC §4.5, Q8, D-28): an agent done / failed and a CI green / red move the
// character's mood by `DEV_MOOD` — the first source that lowers it. The caller (`reactions.ts`) applies it when a
// reaction shows (entered live or from the queue, or its mark over an open chat), together with the cooldown stamp: a
// CI red counts once per run (a green only comes after a red: `ciStep`), an agent fact at most once per its row's
// cooldown in its session and once per its `globalFloorMs` across sessions (a reaction queued twice once), and nothing
// moves while hidden or away or for a queued reaction that goes stale.
import { DEV_MOOD } from '../../content/dev.ts';
import { raiseMood } from '../mood.ts';
import type { StepResult, CoreState } from '../types.ts';
import type { DevSignal } from './signals.ts';

type DevMoodKey = keyof typeof DEV_MOOD;

function moodKeyOf(signal: DevSignal): DevMoodKey | null {
  if (signal.source === 'agent') return signal.kind === 'done' || signal.kind === 'failed' ? signal.kind : null;
  if (signal.source === 'ci') return signal.kind === 'running' ? null : signal.kind;
  return null;
}

/** The signal's mood delta added to the mood drifted to `now` (clamped, re-dated) + `PersistMood`; else unchanged. */
export function moveMood(state: CoreState, signal: DevSignal, now: number): StepResult {
  const key = moodKeyOf(signal);
  if (key === null) return { state, effects: [] };
  const mood = raiseMood(state.mood, DEV_MOOD[key], now);
  return { state: { ...state, mood }, effects: [{ type: 'PersistMood', id: state.character.id, mood }] };
}
