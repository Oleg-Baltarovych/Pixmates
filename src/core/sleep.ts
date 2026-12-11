// Sleep, wake and hidden (SPEC §4.1 rows 95 and 40, plan M1-11). Pure transitions the engine (M1-14) routes
// `user-idle`, `power`, `visibility` and `click` to. Each handler records what main reported in `CoreState.presence`
// and then settles: the state presence demands (`hidden` > `sleep` > awake) is entered when the priority table lets
// it preempt; otherwise it waits, and the engine calls `settle` again when the current timed state ends (a `defer`
// for a non-reaction is re-derived, never queued: plan M1-04). Leaving `sleep` / `hidden` is not arbitration: the
// state ends once its cause is gone. A click on a sleeper wakes it with a startle (plan M1-04/M1-10: cursor reactions
// are dropped while asleep, so the click never reaches `arbitrate` or the poke count).
import { SLEEP_SHOW, USER_IDLE_SLEEP_MS } from '../content/behavior.ts';
import { arbitrate, queueAfterEnter } from './behavior/priorities.ts';
import { enterReaction, onPoke, type CursorContext } from './cursor.ts';
import { sensingEffect } from './sensing.ts';
import { NOTHING } from './state.ts';
import { commitSwitchNow, proceedSwitch } from './switch.ts';
import { travelX } from './travel.ts';
import type { CoreState, Effect, Interrupt, PowerState, Presence, StepResult } from './types.ts';

type Demand = Extract<Interrupt, 'hidden' | 'sleep'> | 'awake';

/** What presence asks for: a hidden stage outranks sleep; away (lock / suspend) or idle long enough → sleep. */
function demandOf({ shown, away, idleMs }: Presence): Demand {
  if (!shown) return 'hidden';
  if (away !== null || idleMs >= USER_IDLE_SLEEP_MS) return 'sleep';
  return 'awake';
}

/**
 * Stops where it stands (a walk at its live stride x), front-facing; nothing due of its own until an event ends it
 * (a switch request still loading is due at its timeout: the engine adds `switchDueAt`, `core/switch.ts`).
 */
function enterSleep(state: CoreState, now: number): StepResult {
  const x = travelX(state, now);
  const next: CoreState = {
    ...state,
    pos: { ...state.pos, x },
    behavior: { kind: 'sleep', since: now, until: null },
    wakeAt: null,
  };
  return { state: next, effects: [...sleepShow(next), sensingEffect(next)] };
}

/**
 * What a sleeper shows where it lies: the pack's `sleep` anim (base idle if it has none) and the Zzz, which lasts until
 * the next `Show` (so a re-shown sleeper, e.g. re-homed by the engine, carries it again).
 */
export function sleepShow(state: CoreState): readonly Effect[] {
  const { x, y } = state.pos;
  const anim = state.character.anims.includes(SLEEP_SHOW.anim) ? SLEEP_SHOW.anim : state.character.idle;
  return [
    { type: 'Show', anim, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } },
    { type: 'Fx', mark: SLEEP_SHOW.fx, untilMs: null },
  ];
}

/**
 * The stage window is gone: nothing shown, every waiting reaction dropped (SPEC §4.1), nothing due of its own (the engine
 * adds a still-loading switch's timeout). A switch on stage or ready to go commits first (hidden 95 > switch 92: plan M1-11/13), the same
 * path as a drag interrupting it, so the new character is the one shown again.
 */
function enterHidden(state: CoreState, now: number): StepResult {
  const committed = commitSwitchNow(state, now);
  const from = committed.state;
  const behavior = { kind: 'hidden', since: now, until: null } as const;
  const next: CoreState = {
    ...from,
    pos: { ...from.pos, x: travelX(from, now) },
    behavior,
    throttle: { ...from.throttle, pending: queueAfterEnter(behavior, from.throttle.pending) },
    // Dev signals waiting in their queue are dropped too (M4-03).
    dev: { ...from.dev, pending: [] },
    wakeAt: null,
  };
  return { state: next, effects: [...committed.effects, sensingEffect(next)] };
}

/** Back to the base idle where it stands, due at once so the engine picks an activity. */
function wake(state: CoreState, now: number): StepResult {
  const { x, y } = state.pos;
  const next: CoreState = {
    ...state,
    behavior: { kind: 'idle', anim: state.character.idle, since: now, until: null },
    wakeAt: now,
  };
  return {
    state: next,
    effects: [
      { type: 'Show', anim: state.character.idle, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } },
      sensingEffect(next),
    ],
  };
}

function enter(state: CoreState, demand: Demand, now: number): StepResult {
  switch (demand) {
    case 'hidden':
      return enterHidden(state, now);
    case 'sleep':
      return enterSleep(state, now);
    case 'awake':
      return wake(state, now);
  }
}

/**
 * Brings the state in line with `presence` and a waiting switch, in priority order (hidden 95 > switch 92 > sleep
 * 40): leaves `sleep` / `hidden` once its cause is gone (into whatever presence now demands), enters a demanded
 * `hidden` when it preempts the current state, else starts a ready switch when it preempts (`proceedSwitch`), else
 * enters a demanded `sleep` when it preempts; otherwise leaves the state alone (the engine settles again when a timed
 * state ends). A no-op when the state already matches.
 */
export function settle(state: CoreState, now: number): StepResult {
  const demand = demandOf(state.presence);
  const { kind } = state.behavior;
  // `Demand` reuses the behaviour kinds `hidden` / `sleep` by name ('awake' is no kind), so equal means "already there".
  if (kind === demand) return { state, effects: NOTHING };
  if (kind === 'sleep' || kind === 'hidden') return enter(state, demand, now);
  if (demand === 'hidden') {
    return arbitrate(state.behavior, demand) === 'preempt' ? enter(state, demand, now) : { state, effects: NOTHING };
  }
  const switched = proceedSwitch(state, now);
  if (switched.state !== state) return switched;
  if (demand === 'sleep' && arbitrate(state.behavior, demand) === 'preempt') return enter(state, demand, now);
  return { state, effects: NOTHING };
}

const withPresence = (state: CoreState, presence: Presence): CoreState => ({ ...state, presence });

/**
 * Direct input proves the user is here (a click, drag-start, context-menu: plan M1-14): the idle report and any away
 * state are cleared, so a stale report cannot put the character to sleep when the current timed state ends. Does not
 * settle; the caller's transition (or the next `settle`) acts on it.
 */
export const markPresent = (state: CoreState): CoreState =>
  withPresence(state, { ...state.presence, idleMs: 0, away: null });

/** A `user-idle` report (ms since the last input). */
export const onUserIdle = (state: CoreState, idleMs: number, now: number): StepResult =>
  settle(withPresence(state, { ...state.presence, idleMs }), now);

/**
 * A `power` event. A lock outranks a suspend (resuming a locked session keeps it away); unlocking means the user just
 * signed in, so it also clears the idle report (it may predate the lock).
 */
export function onPower(state: CoreState, power: PowerState, now: number): StepResult {
  const { presence } = state;
  switch (power) {
    case 'lock':
      return settle(withPresence(state, { ...presence, away: 'lock' }), now);
    case 'suspend':
      return settle(withPresence(state, { ...presence, away: presence.away ?? 'suspend' }), now);
    case 'resume':
      return presence.away === 'suspend'
        ? settle(withPresence(state, { ...presence, away: null }), now)
        : settle(state, now);
    case 'unlock':
      return settle(withPresence(state, { ...presence, idleMs: 0, away: null }), now);
  }
}

/** The stage was shown or hidden (tray / menu «hide», M1-23/25). */
export const onVisibility = (state: CoreState, shown: boolean, now: number): StepResult =>
  settle(withPresence(state, { ...state.presence, shown }), now);

/**
 * A click on the character. On a sleeper it is a wake transition: the user is present (idle and away cleared) and the
 * character wakes with a startle, past arbitration and the startle cooldown, without counting a poke. Otherwise it is
 * a poke (`onPoke`: dropped while hidden, ignored while dragged).
 */
export function onClick(state: CoreState, now: number, ctx: CursorContext): StepResult {
  if (state.behavior.kind !== 'sleep') return onPoke(state, now, ctx);
  const woken = enterReaction(markPresent(state), 'startle', now, ctx);
  return { state: woken.state, effects: [...woken.effects, sensingEffect(woken.state)] };
}
