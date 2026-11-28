// The behaviour engine (ADR 002, SPEC §4, plan M1-14): `step(state, event, now)` → `{ state, effects, wakeAt }`. Pure
// and deterministic. It checks the event, catches up on deadlines that passed before it, routes it to its core module
// (input → cursor / sleep / physics, presence → sleep, switch → switch), runs whatever became due at `now`, and
// returns the effects with one `Show` at most and one `SetSensing` when the cadence changed. When a timed state ends
// into a resting one, presence and a waiting switch are settled first (`settle`), then the dedup queue, then the next
// activity is picked (only from a resting state). `wakeAt` = min(the behaviour's own deadline, a loading switch's
// timeout): the core modules never write the switch timeout into `CoreState.wakeAt`, so nothing stale is left behind.
import { SHARED_ACTIVITIES } from '../../content/activities.ts';
import {
  ENGINE_CHAIN_MAX,
  PENDING_MAX_AGE_MS,
  REACTION_COOLDOWN_MS,
  WAKE_WORLD_WAIT_MS,
} from '../../content/behavior.ts';
import { CURSOR_ANIMS, DEFAULT_CURSOR_ANIMS } from '../../content/cursor.ts';
import { startActivity } from '../activities.ts';
import { enterReaction, onPointer, onPointerLeave, type CursorContext } from '../cursor.ts';
import { bandOf } from '../mood.ts';
import { runsAt } from '../clock.ts';
import { advanceFlight, checkSupport, replanFlight, startFlight, supportOf } from '../physics.ts';
import { sensingChange, sensingOf } from '../sensing.ts';
import { markPresent, onClick, onPower, onUserIdle, onVisibility, settle, sleepShow } from '../sleep.ts';
import { NOTHING, resumeBehavior } from '../state.ts';
import { advanceSwitch, commitSwitchNow, onCharacterLoaded, onSwitch, switchDueAt } from '../switch.ts';
import { advanceTravel, travelX, turnBack } from '../travel.ts';
import type {
  AnimName,
  Behavior,
  CoreEvent,
  CoreState,
  Effect,
  EngineStep,
  PointerInput,
  StepResult,
  World,
} from '../types.ts';
import { checkEvent } from '../validate.ts';
import { arbitrate } from './priorities.ts';
import { dequeueReady } from './throttle.ts';

const QUEUE_LIMITS = { maxAgeMs: PENDING_MAX_AGE_MS, cooldownMs: REACTION_COOLDOWN_MS } as const;

const unchanged = (state: CoreState): StepResult => ({ state, effects: NOTHING });

/** Runs `next` on the state `first` produced; the effects in order. */
function then(first: StepResult, next: (state: CoreState) => StepResult): StepResult {
  const second = next(first.state);
  if (first.effects.length === 0) return second;
  if (second.effects.length === 0) return { state: second.state, effects: first.effects };
  return { state: second.state, effects: [...first.effects, ...second.effects] };
}

/** When main must wake the core next: the behaviour's deadline or a loading switch's timeout, whichever comes first. */
export function wakeAtOf(state: CoreState, now: number): number | null {
  const own = state.wakeAt;
  const switchDue = switchDueAt(state, now);
  if (own === null) return switchDue;
  return switchDue === null ? own : Math.min(own, switchDue);
}

/** The character's cursor anims (M1-15 per-character table; the shared defaults until then). */
const cursorContext = (state: CoreState): CursorContext => ({
  anims: CURSOR_ANIMS[state.character.id] ?? DEFAULT_CURSOR_ANIMS,
});

export function step(state: CoreState, event: CoreEvent, now: number): EngineStep {
  const reason = checkEvent(event, now);
  if (reason !== undefined) {
    return { state, effects: [{ type: 'Rejected', event: event.type, reason }], wakeAt: wakeAtOf(state, now) };
  }
  const result = then(
    then(advance(rebase(state, now), now), (caught) =>
      then(route(caught, event, now), (routed) => afterWake(caught, routed, now)),
    ),
    (routed) => advance(routed, now),
  );
  return {
    state: result.state,
    effects: tidy(result.effects, state, result.state),
    wakeAt: wakeAtOf(result.state, now),
  };
}

/**
 * One `Show` per step (the stage applies the last as a snapshot, M1-22; a dropped earlier one changes nothing: every
 * `Show` replaces the pose and clears a null-FX), and the module `SetSensing`s replaced by one for the step's net change.
 */
function tidy(effects: readonly Effect[], before: CoreState, after: CoreState): readonly Effect[] {
  const lastShow = effects.findLastIndex((effect) => effect.type === 'Show');
  const kept = effects.filter(
    (effect, index) => effect.type !== 'SetSensing' && (effect.type !== 'Show' || index === lastShow),
  );
  const sensing = sensingChange(before, after);
  if (kept.length === effects.length && sensing.length === 0) return effects;
  return [...kept, ...sensing];
}

function route(state: CoreState, event: CoreEvent, now: number): StepResult {
  switch (event.type) {
    case 'tick':
      return unchanged(state);
    case 'world':
      return onWorld(state, event.world, now);
    case 'input':
      return onInput(state, event.input, now);
    case 'user-idle':
      return onUserIdle(state, event.idleMs, now);
    case 'power':
      return onPower(state, event.state, now);
    case 'visibility':
      return onVisibility(state, event.shown, now);
    case 'switch':
      return onSwitch(state, event.to, event.mood, now);
    case 'character-loaded':
      return onCharacterLoaded(state, event, now);
    case 'menu-closed':
      return closeMenu(state, now);
  }
}

// --- input -------------------------------------------------------------------------------------------------------

function setHitThrough(state: CoreState, ignore: boolean): StepResult {
  if (state.hitThrough === ignore) return unchanged(state);
  return { state: { ...state, hitThrough: ignore }, effects: [{ type: 'SetHitThrough', ignore }] };
}

const still = (anim: AnimName, x: number, y: number): Effect => ({
  type: 'Show',
  anim,
  facing: 'front',
  playback: 'fwd',
  motion: { kind: 'still', x, y },
});

function onInput(state: CoreState, input: PointerInput, now: number): StepResult {
  const { kind } = state.behavior;
  if (input.kind === 'hover') {
    // During a drag the cursor may outrun the sprite; keep the mouse captured until drag-end.
    return kind === 'drag' ? unchanged(state) : setHitThrough(state, !input.overOpaque);
  }
  // The hidden stage takes no input (main stops capturing, M1-22/23); anything that slips through is ignored.
  if (kind === 'hidden') return unchanged(state);
  const ctx = cursorContext(state);
  switch (input.kind) {
    case 'pointer':
      return onPointer(state, input, now, ctx);
    case 'pointer-leave':
      return onPointerLeave(state);
    case 'click':
      // A click on a sleeper is its wake transition (`onClick` marks presence itself); on anyone else, a poke.
      return onClick(kind === 'sleep' ? state : markPresent(state), now, ctx);
    case 'drag-start':
      return startDrag(state, now);
    case 'drag-end':
      return kind === 'drag' ? startFlight(state, input, input, now) : unchanged(state);
    case 'context-menu':
      return openMenu(markPresent(state), input.x, input.y, now);
  }
}

/**
 * Picked up (drag beats everything): the user is present; a switch on stage or ready commits at once, so the new
 * character is the one in the hand (SPEC §4.4); a walker stops at its live stride x. A second drag-start is a no-op.
 */
function startDrag(state: CoreState, now: number): StepResult {
  if (state.behavior.kind === 'drag') return unchanged(state);
  const committed = commitSwitchNow(markPresent(state), now);
  return then(committed, (from) => {
    const captured = setHitThrough(from, false);
    const x = travelX(from, now);
    const { y } = from.pos;
    return {
      state: {
        ...captured.state,
        pos: { ...from.pos, x },
        behavior: { kind: 'drag', since: now, until: null },
        wakeAt: null,
      },
      effects: [...captured.effects, still('drag', x, y)],
    };
  });
}

/**
 * Right-click (SPEC §4.1, 60): the menu opens where it preempts (anything below it, sleep included); the character
 * stops where it stands and attends, front-facing, until `menu-closed`. Otherwise (drag row, switch, an open menu)
 * nothing opens.
 */
function openMenu(state: CoreState, x: number, y: number, now: number): StepResult {
  if (arbitrate(state.behavior, 'menu') !== 'preempt') return unchanged(state);
  const at = travelX(state, now);
  return {
    state: {
      ...state,
      pos: { ...state.pos, x: at },
      behavior: { kind: 'menu', since: now, until: null },
      wakeAt: null,
    },
    effects: [still(state.character.idle, at, state.pos.y), { type: 'OpenMenu', x, y }],
  };
}

/** The menu closed: back to the base idle, due now (settle → queue → pick). A no-op outside `menu` (plan M1-25). */
function closeMenu(state: CoreState, now: number): StepResult {
  if (state.behavior.kind !== 'menu') return unchanged(state);
  return {
    state: { ...state, behavior: { kind: 'idle', anim: state.character.idle, since: now, until: null }, wakeAt: now },
    effects: NOTHING,
  };
}

// --- deadlines ---------------------------------------------------------------------------------------------------

/**
 * The clock stepped back past the start of a state with a deadline (NTP, a manual change): its times are shifted so
 * its deadline is `now`, and it ends at once, instead of holding a timed state until the clock catches up
 * (`core/clock.ts` `runsAt` covers the "since the last X" limits the same way). Event-ended states are left alone.
 */
function rebase(state: CoreState, now: number): CoreState {
  const { behavior, wakeAt } = state;
  if (behavior.since <= now || wakeAt === null) return state;
  const shift = Math.min(0, now - wakeAt);
  const by = (time: number): number => time + shift;
  const since = by(behavior.since);
  const shifted: Behavior =
    behavior.kind === 'react'
      ? {
          ...behavior,
          since,
          until: by(behavior.until),
          restUntil: behavior.restUntil === null ? null : by(behavior.restUntil),
        }
      : behavior.until === null
        ? { ...behavior, since }
        : { ...behavior, since, until: by(behavior.until) };
  return { ...state, behavior: shifted, wakeAt: by(wakeAt) };
}

/** Runs every transition due at `now`, in order (bounded by `ENGINE_CHAIN_MAX`). */
function advance(state: CoreState, now: number): StepResult {
  let result = unchanged(state);
  for (let i = 0; i < ENGINE_CHAIN_MAX; i += 1) {
    const next = dueOnce(result.state, now);
    if (next.state === result.state) break;
    result = then(result, () => next);
  }
  return result;
}

/** One due transition, or the state unchanged when nothing is due at `now`. */
function dueOnce(state: CoreState, now: number): StepResult {
  const switchDue = switchDueAt(state, now);
  if (switchDue !== null && switchDue <= now) {
    const expired = advanceSwitch(state, now);
    if (expired.state !== state) return expired;
  }
  if (state.wakeAt === null || state.wakeAt > now) return unchanged(state);
  switch (state.behavior.kind) {
    case 'turn':
    case 'walk':
      return advanceTravel(state, now);
    case 'fall':
    case 'land':
      return advanceFlight(state, now);
    case 'switch_out':
    case 'switch_in':
      return advanceSwitch(state, now);
    case 'react':
      return endReaction(state, now);
    case 'idle':
    case 'sit_edge':
    case 'activity':
      return afterRest(state, now, false);
    case 'drag':
    case 'sleep':
    case 'menu':
    case 'hidden':
      // Event-ended states have no deadline of their own; a stale one is dropped, never acted on.
      return { state: { ...state, wakeAt: null }, effects: NOTHING };
  }
}

/**
 * A reaction ran out: the resting state it interrupted comes back — until its own deadline if that is still ahead
 * (`restUntil`), else due now for a fresh pick — after presence, a waiting switch and the queue had their turn.
 */
function endReaction(state: CoreState, now: number): StepResult {
  const { behavior } = state;
  if (behavior.kind !== 'react' || now < behavior.until) return unchanged(state);
  const { restUntil } = behavior;
  const resumed: CoreState = {
    ...state,
    behavior: resumeBehavior(behavior.resume, now),
    wakeAt: restUntil !== null && restUntil > now ? restUntil : now,
  };
  return afterRest(resumed, now, true);
}

/**
 * A resting state that just began (`entered`: a reaction ended) or whose time is up: first `settle` (a demanded
 * hidden / sleep or a ready switch that had to wait, plan M1-04 `defer` = re-derive), then the next fresh reaction in
 * the dedup queue (`PENDING_MAX_AGE_MS`, cooldown re-checked), then, if due, the next activity; else it keeps resting
 * (shown when it just began).
 */
function afterRest(state: CoreState, now: number, entered: boolean): StepResult {
  const settled = settle(state, now);
  if (settled.state.behavior !== state.behavior) return settled;
  return then(settled, (from) => {
    const { next, throttle } = dequeueReady(from.throttle, now, QUEUE_LIMITS);
    const queued: CoreState = { ...from, throttle };
    if (next !== null) return enterReaction(queued, next.reaction, now, cursorContext(queued));
    const shown = entered ? reshow(queued, now).effects : NOTHING;
    if (queued.wakeAt === null || queued.wakeAt > now) return { state: queued, effects: shown };
    const waitingSince = queued.worldWaitSince;
    if (waitingSince !== null && runsAt(now, waitingSince, WAKE_WORLD_WAIT_MS)) {
      return { state: { ...queued, wakeAt: waitingSince + WAKE_WORLD_WAIT_MS }, effects: shown };
    }
    return pick({ ...queued, worldWaitSince: null }, now);
  });
}

// --- world ----------------------------------------------------------------------------------------------------------

const isResting = ({ kind }: Behavior): boolean => kind === 'idle' || kind === 'sit_edge' || kind === 'activity';

/** States with desktop sensing off (SPEC §4.2): what the core knows of the windows may be stale when they end. */
const isDormant = ({ kind }: Behavior): boolean => kind === 'sleep' || kind === 'hidden';

const clampX = ({ workArea }: World, x: number): number => Math.min(workArea.width, Math.max(0, x));

/**
 * A fresh desktop snapshot: the post-wake pick no longer waits for it (a held rest becomes due now), and the
 * character is checked against it (`restand`).
 */
function onWorld(state: CoreState, world: World, now: number): StepResult {
  const since = state.worldWaitSince;
  const held = since !== null && isResting(state.behavior) && state.wakeAt === since + WAKE_WORLD_WAIT_MS;
  return restand({ ...state, world, worldWaitSince: null, wakeAt: held ? now : state.wakeAt }, state.pos.y, now);
}

/**
 * Where the character stands in `state.world` (after a snapshot or a wake): a fall is re-planned (`pos` is its
 * landing); a dragged or hidden one is re-homed without a show (onto the floor when its window is gone, so a stale
 * window top is never kept); a switch in progress whose window is gone commits at once, as a drag would (SPEC §4.4),
 * and the new character falls; anyone else is re-homed via `surfaceUnder` or falls from rest (`checkSupport`), then
 * kept inside the work area and re-shown when its spot moved (`prevY` = the y it was shown at).
 */
function restand(state: CoreState, prevY: number, now: number): StepResult {
  const { behavior, world, pos } = state;
  switch (behavior.kind) {
    case 'fall':
      return replanFlight(state, now);
    case 'drag':
    case 'hidden': {
      const placed = supportOf(world, pos) ?? { surface: { kind: 'floor' }, x: pos.x, y: world.workArea.height };
      return unchanged({ ...state, pos: { ...placed, x: clampX(world, placed.x) } });
    }
    case 'switch_out':
    case 'switch_in': {
      const placed = supportOf(world, pos);
      if (placed !== null) return unchanged({ ...state, pos: { ...placed, x: clampX(world, placed.x) } });
      return then(commitSwitchNow(state, now), (committed) => checkSupport(committed, now));
    }
    case 'idle':
    case 'sit_edge':
    case 'activity':
    case 'turn':
    case 'walk':
    case 'react':
    case 'land':
    case 'sleep':
    case 'menu': {
      const supported = checkSupport(state, now);
      return supported.effects.length > 0 ? supported : reclamp(supported.state, prevY, now);
    }
  }
}

/** Keeps a standing character inside the work area (a walker whose live x left it stops there) and re-shows it if it moved. */
function reclamp(state: CoreState, prevY: number, now: number): StepResult {
  const { behavior, pos, world } = state;
  if (behavior.kind === 'walk') {
    const live = travelX(state, now);
    const inside = clampX(world, live);
    if (inside !== live) return turnBack(state, behavior.dir, inside, now);
  }
  const x = clampX(world, pos.x);
  if (x === pos.x && pos.y === prevY) return unchanged(state);
  return reshow({ ...state, pos: { ...pos, x } }, now);
}

/**
 * Leaving `sleep` / `hidden` (sensing was off): support is checked against the world as known, and while desktop
 * sensing runs again the next pick waits for the first snapshot (`worldWaitSince`, at most `WAKE_WORLD_WAIT_MS`).
 */
function afterWake(before: CoreState, state: CoreState, now: number): StepResult {
  if (!isDormant(before.behavior) || isDormant(state.behavior)) return unchanged(state);
  return then(restand(state, state.pos.y, now), (stood) =>
    unchanged(sensingOf(stood).desktop === 'off' ? stood : { ...stood, worldWaitSince: now }),
  );
}

/** The next activity, picked in the mood band at `now` (SPEC §4.5) from the character's catalogue. */
function pick(state: CoreState, now: number): StepResult {
  return startActivity(state, now, { band: bandOf(state.mood, now), catalogue: SHARED_ACTIVITIES });
}

/**
 * The current pose shown again where it stands (after it moved without a transition): a still state's anim, a turn
 * replayed, a sleeper with its Zzz; a walk ends with the reversed turn at its live x (its shown path is stale). Nothing
 * for the states that are not standing (drag, fall, switch, hidden).
 */
function reshow(state: CoreState, now: number): StepResult {
  const { behavior, pos } = state;
  const shown = (effect: Effect): StepResult => ({ state, effects: [effect] });
  switch (behavior.kind) {
    case 'idle':
    case 'activity':
    case 'react':
      return shown(still(behavior.anim, pos.x, pos.y));
    case 'sit_edge':
    case 'land':
      return shown(still(behavior.kind, pos.x, pos.y));
    case 'menu':
      return shown(still(state.character.idle, pos.x, pos.y));
    case 'sleep':
      return { state, effects: sleepShow(state) };
    case 'turn':
      return shown({
        type: 'Show',
        anim: 'turn',
        facing: behavior.dir,
        playback: behavior.then.kind === 'walk' ? 'fwd' : 'rev',
        motion: { kind: 'still', x: pos.x, y: pos.y },
      });
    case 'walk':
      return turnBack(state, behavior.dir, travelX(state, now), now);
    case 'drag':
    case 'fall':
    case 'switch_out':
    case 'switch_in':
    case 'hidden':
      return unchanged(state);
  }
}
