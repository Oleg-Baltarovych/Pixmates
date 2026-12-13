// The first-run welcome (plan M-DIST Design → First-run experience (a), (b), (h); MD-06). Main sends `app{op:
// 'first-run'}` while the profile was never welcomed; the core holds it (`CoreState.welcome`) until the character has
// been on stage and settled — shown, the user not away, not asleep / dragged / falling / landing / switching — for
// `WELCOME.delayMs`. Leaving that (hidden, asleep, picked up, …) starts the count again from the next landing. When
// it is due and the character rests — idle, sitting, or an idle activity, which runs at the «nothing» row of SPEC
// §4.1 and is cut short by the wave like by the picker's next pick — it plays the shared `wave` activity for
// `WELCOME.holdMs` and asks main for `Notice{kind: 'welcome'}`, once. Never mid-walk / turn, mid-reaction (cursor or
// dev, `react`), in the menu or the chat: it waits for that to end. An open chat drops it: the user already found the
// chat. Either end emits one `PersistWelcomed`, the only thing main writes `welcomed` from, so a quit before it shows
// brings it back next launch.
import { WELCOME } from '../content/stage.ts';
import { remember } from './activities.ts';
import { NOTHING } from './state.ts';
import type { BehaviorKind, CoreState, Effect, StepResult, WelcomeState } from './types.ts';

const WAITING: WelcomeState = { kind: 'waiting' };
const DONE: WelcomeState = { kind: 'done' };

/** States the welcome never counts through: the character is not standing still on stage. */
const UNSETTLED: ReadonlySet<BehaviorKind> = new Set([
  'hidden',
  'sleep',
  'drag',
  'fall',
  'land',
  'switch_out',
  'switch_in',
]);

/** States the wave may replace: rests at the «nothing» row (an idle activity included, see the header). */
const RESTING: ReadonlySet<BehaviorKind> = new Set(['idle', 'sit_edge', 'activity']);

const PERSIST: readonly Effect[] = [{ type: 'PersistWelcomed' }];

const settled = ({ presence, behavior }: CoreState): boolean =>
  presence.shown && presence.away === null && !UNSETTLED.has(behavior.kind);

/** `app{op: 'first-run'}`: arms the welcome unless it was asked for (or told / dropped) already this run. */
export function onFirstRun(state: CoreState): StepResult {
  if (state.welcome.kind !== 'none') return { state, effects: NOTHING };
  return { state: { ...state, welcome: WAITING }, effects: NOTHING };
}

/** When the settled count ends (strictly after `now`), for main's timer; null = nothing to wake for. */
export function welcomeDueAt(state: CoreState, now: number): number | null {
  const { welcome } = state;
  if (welcome.kind !== 'settling') return null;
  const due = welcome.since + WELCOME.delayMs;
  return due > now ? due : null;
}

const withWelcome = (state: CoreState, welcome: WelcomeState): StepResult =>
  state.welcome === welcome ? { state, effects: NOTHING } : { state: { ...state, welcome }, effects: NOTHING };

/**
 * Runs after every engine step: drops the welcome for an open chat, (re)starts or resets the settled count, and tells
 * it when due and resting. A count stamped after `now` (clock stepped back) restarts at `now`.
 */
export function welcomeStep(state: CoreState, now: number): StepResult {
  const { welcome } = state;
  if (welcome.kind === 'none' || welcome.kind === 'done') return { state, effects: NOTHING };
  if (state.chat !== null) return { state: { ...state, welcome: DONE }, effects: PERSIST };
  if (!settled(state)) return withWelcome(state, WAITING);
  const since = welcome.kind === 'settling' && welcome.since <= now ? welcome.since : now;
  const counting = withWelcome(
    state,
    welcome.kind === 'settling' && welcome.since === since ? welcome : { kind: 'settling', since },
  );
  if (now < since + WELCOME.delayMs || !RESTING.has(state.behavior.kind)) return counting;
  return wave(counting.state, now);
}

/** The `wave` activity in place, front-facing, for `WELCOME.holdMs` (the base idle for a pack without it) + the notice. */
function wave(state: CoreState, now: number): StepResult {
  const { character, pos } = state;
  const anim = character.anims.includes(WELCOME.anim) ? WELCOME.anim : character.idle;
  const until = now + WELCOME.holdMs;
  return {
    state: {
      ...state,
      behavior: { kind: 'activity', id: WELCOME.activity, anim, since: now, until },
      recent: remember(state.recent, WELCOME.activity, now),
      welcome: DONE,
      wakeAt: until,
    },
    effects: [
      { type: 'Show', anim, facing: 'front', playback: 'fwd', motion: { kind: 'still', x: pos.x, y: pos.y } },
      { type: 'Notice', notice: { kind: 'welcome' } },
      ...PERSIST,
    ],
  };
}
