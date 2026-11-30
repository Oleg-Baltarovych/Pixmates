// Character switch (SPEC §4.4, D-8, plan M1-13). Pure transitions the engine (M1-14) routes `switch`,
// `character-loaded` and the switch deadlines to. The core never writes a request's timeout into `wakeAt`: after
// every core call the engine schedules min(`wakeAt`, `switchDueAt`), so a dropped request leaves nothing stale behind.
// Order: the request asks main to load the new pack while the current character carries on; once it is loaded and a
// switch may preempt (priority 92), the old one leaves — a turn and a walk past the nearest side of the stage when that
// walk is short enough, else a poof — then `PersistMood` (old) → `CommitSwitch` → `PersistActive`, and the new one
// arrives at the same spot the same way. A load that fails or times out drops the request: the current character
// never left, so it simply stays. A drag or a hide during the transition commits at once (`commitSwitchNow`). A
// request that has to wait (drag, fall, land, another transition) stays in `CoreState.switching`, and `settle`
// (`core/sleep.ts`) starts it when the current timed state ends.
import { SWITCH_LOAD_TIMEOUT_MS, SWITCH_POOF, SWITCH_WALK_MAX_MS } from '../content/behavior.ts';
import { SPRITE_FRAME_WIDTH_ART, WALK_TRAVEL } from '../content/stage.ts';
import { dirSign, MS_PER_S } from '../shared/motion.ts';
import { arbitrate } from './behavior/priorities.ts';
import { runsAt } from './clock.ts';
import { sensingChange } from './sensing.ts';
import { NOTHING } from './state.ts';
import { artPxDipOf } from './surfaces.ts';
import { stepDipOf, toDeviceGrid, travelX, turnBack, turnMs } from './travel.ts';
import type {
  Arrival,
  CharacterId,
  CoreEvent,
  CoreState,
  Direction,
  Effect,
  MoodState,
  StepResult,
  SwitchRequest,
  SwitchWalk,
} from './types.ts';
import { toCharacterRef } from './validate.ts';

export type LoadedEvent = Extract<CoreEvent, { type: 'character-loaded' }>;

const WALK_ANIM = 'walk';
const HALF = 2;

const opposite = (dir: Direction): Direction => (dir === 'left' ? 'right' : 'left');

const walkMs = (steps: number): number => (steps * MS_PER_S) / WALK_TRAVEL.fps;

/**
 * Has a still-loading request run out of time at `now`? Clock-back safe (`runsAt`): a request stamped after `now` (the
 * clock stepped back) counts as expired, so it can never freeze waiting for the clock to catch up.
 */
const loadExpired = (request: Extract<SwitchRequest, { kind: 'loading' }>, now: number): boolean =>
  !runsAt(now, request.requestedAt, SWITCH_LOAD_TIMEOUT_MS);

/**
 * When the core must look at the switch again: a still-loading request's timeout (`now` once it has expired, incl. a
 * clock step back); null = nothing due. The engine (M1-14) wakes at min(`wakeAt`, this) after every core call.
 */
export function switchDueAt({ switching }: CoreState, now: number): number | null {
  if (switching?.kind !== 'loading') return null;
  const deadline = switching.requestedAt + SWITCH_LOAD_TIMEOUT_MS;
  // A non-finite `now` (a rejected step) cannot expire anything: the stored deadline, never NaN.
  return Number.isFinite(now) && loadExpired(switching, now) ? now : deadline;
}

type AbortReason = Extract<Effect, { type: 'AbortSwitch' }>['reason'];

const abort = (id: CharacterId, reason: AbortReason): Effect => ({ type: 'AbortSwitch', id, reason });

const requestId = (request: SwitchRequest): CharacterId =>
  request.kind === 'loading' ? request.id : request.character.id;

/** The character the stage is heading for: the target of a `switch_out` on stage, else the active one. */
const headingFor = ({ behavior, character }: CoreState): CharacterId =>
  behavior.kind === 'switch_out' ? behavior.to.character.id : character.id;

/**
 * The character the stage ends up with if nothing else is asked: a waiting request's target, else the one the stage
 * is heading for. The tray / hotkey "next" counts from it (SPEC §4.4), so "next" pressed again while a switch loads
 * moves past the pending target instead of asking for it twice.
 */
export const switchTarget = (state: CoreState): CharacterId =>
  state.switching === null ? headingFor(state) : requestId(state.switching);

/**
 * The user asked for `to`, which arrives with its stored `mood`. Main loads the pack (`LoadCharacter`) while the
 * current character carries on; the request is due at its load timeout (`switchDueAt`). Asking for the character the
 * stage is heading for (the active one, or the target of a `switch_out` on stage), or for the one already requested,
 * changes nothing, except that the former cancels a request still waiting; a request for another character replaces a
 * waiting one (`AbortSwitch: superseded`, so main drops that pack). A transition already on stage is not cancelled: a
 * new request — also one back to the character now leaving — waits for it to end and then switches as usual.
 */
export function onSwitch(state: CoreState, to: CharacterId, mood: MoodState, now: number): StepResult {
  const waitingId = state.switching === null ? null : requestId(state.switching);
  if (waitingId === to || (waitingId === null && to === headingFor(state))) return { state, effects: NOTHING };
  const dropped = waitingId === null ? NOTHING : [abort(waitingId, 'superseded')];
  if (to === headingFor(state)) return { state: { ...state, switching: null }, effects: dropped };
  return {
    state: { ...state, switching: { kind: 'loading', id: to, mood, requestedAt: now } },
    effects: [...dropped, { type: 'LoadCharacter', id: to }],
  };
}

/**
 * Main reports the requested pack loaded (or not). A result for any other pack, or none requested, is ignored; one
 * once the timeout has run out is too late (the same boundary as in `advanceSwitch`: `AbortSwitch: timeout`). A
 * failed load drops the request (main already knows and logs it); a loaded pack the core refuses drops it with
 * `AbortSwitch: refused`, so main drops that atlas. A loaded one is ready and proceeds at once when it can
 * (`proceedSwitch`).
 */
export function onCharacterLoaded(state: CoreState, event: LoadedEvent, now: number): StepResult {
  const waiting = state.switching;
  if (waiting?.kind !== 'loading' || waiting.id !== event.id) return { state, effects: NOTHING };
  const dropped: CoreState = { ...state, switching: null };
  if (loadExpired(waiting, now)) return { state: dropped, effects: [abort(waiting.id, 'timeout')] };
  if (!event.ok) return { state: dropped, effects: NOTHING };
  // `checkEvent` has refused a broken pack already; this is the same check, kept so the core never trusts the event.
  const checked = toCharacterRef(event.id, event.anims);
  if (!checked.ok) return { state: dropped, effects: [abort(waiting.id, 'refused')] };
  const ready: CoreState = { ...state, switching: { kind: 'ready', character: checked.character, mood: waiting.mood } };
  return proceedSwitch(ready, now);
}

/**
 * A ready request goes ahead when it can: while hidden it commits in place (nothing to show; SPEC §4.1 hidden 95 >
 * switch 92); where a switch preempts (everything below 92, sleep included) the old character starts to leave;
 * otherwise (drag, fall, land, a transition on stage) it waits, and `settle` calls this again when that ends. A ready
 * request for the character already active when it could go is dropped (nothing to switch; no effect, the pack is the
 * one on stage).
 */
export function proceedSwitch(state: CoreState, now: number): StepResult {
  const ready = state.switching;
  if (ready?.kind !== 'ready') return { state, effects: NOTHING };
  const hidden = state.behavior.kind === 'hidden';
  if (!hidden && arbitrate(state.behavior, 'switch') !== 'preempt') return { state, effects: NOTHING };
  const go: CoreState = { ...state, switching: null };
  if (ready.character.id === state.character.id) return { state: go, effects: NOTHING };
  const arrival: Arrival = { character: ready.character, mood: ready.mood };
  return hidden ? commitTo(go, arrival) : leave(go, arrival, now);
}

/**
 * The walk off past the nearest side of the stage from `x`: whole strides until the whole frame is past it, when the
 * pack has `walk`, the surface runs to that side (a window top that stops short would be walked off into the air) and
 * the strides take ≤ `SWITCH_WALK_MAX_MS`. Null = poof.
 */
function walkOff(state: CoreState, x: number): SwitchWalk | null {
  const { world, pos, character } = state;
  if (!character.anims.includes(WALK_ANIM)) return null;
  const { width } = world.workArea;
  const half = (SPRITE_FRAME_WIDTH_ART / HALF) * artPxDipOf(world);
  const toLeft = x + half;
  const toRight = width + half - x;
  const dir: Direction = toLeft <= toRight ? 'left' : 'right';
  const { surface } = pos;
  if (surface.kind === 'window_top' && (dir === 'left' ? surface.left > 0 : surface.right < width)) return null;
  const stepDip = stepDipOf(world);
  const steps = Math.max(1, Math.ceil(Math.min(toLeft, toRight) / stepDip));
  return walkMs(steps) <= SWITCH_WALK_MAX_MS ? { dir, steps, stepDip } : null;
}

/** The switch cover cloud (D-33) until `untilMs`; the same stamp on both halves keeps the stage's clock. */
const cover = (untilMs: number): Effect => ({ type: 'Fx', mark: SWITCH_POOF.fx, untilMs });

const showStill = (anim: string, x: number, y: number): Effect => ({
  type: 'Show',
  anim,
  facing: 'front',
  playback: 'fwd',
  motion: { kind: 'still', x, y },
});

/**
 * The old character starts to leave from where it stands (a walker at its live stride x, snapped to the device-px
 * grid): a turn toward the side it walks off by, or a poof. The request moves into the behaviour.
 */
function leave(state: CoreState, to: Arrival, now: number): StepResult {
  const x = toDeviceGrid(travelX(state, now), state.world);
  const { y } = state.pos;
  const at: CoreState = { ...state, pos: { ...state.pos, x } };
  const walk = walkOff(at, x);
  if (walk === null) {
    // One cloud across the commit (D-33): it starts now over the old idle, the swap happens under its opaque frames.
    const until = now + SWITCH_POOF.swapMs;
    const coverUntil = now + SWITCH_POOF.coverMs;
    const next: CoreState = {
      ...at,
      behavior: { kind: 'switch_out', mode: 'poof', to, since: now, until, coverUntil },
      wakeAt: until,
    };
    return {
      state: next,
      effects: [showStill(state.character.idle, x, y), cover(coverUntil), ...sensingChange(state, next)],
    };
  }
  const until = now + turnMs;
  const next: CoreState = {
    ...at,
    facing: walk.dir,
    behavior: { kind: 'switch_out', mode: 'walk', leg: 'turn', ...walk, to, since: now, until },
    wakeAt: until,
  };
  return {
    state: next,
    effects: [
      { type: 'Show', anim: 'turn', facing: walk.dir, playback: 'fwd', motion: { kind: 'still', x, y } },
      ...sensingChange(state, next),
    ],
  };
}

/**
 * The new character takes over: the old one's mood is persisted first (as stored: unrounded, its own stamp, D-28),
 * then main commits the pack and stores it as active. The newcomer brings its stored mood and starts with fresh
 * per-character memory (cursor trail and pokes, queued reactions, recent activities); cooldowns and the line gap
 * concern the user, not the character, so they carry over. The behaviour is the caller's to set.
 */
function commitTo(state: CoreState, to: Arrival): StepResult {
  const old = state.character;
  return {
    state: {
      ...state,
      character: to.character,
      mood: to.mood,
      cursor: { trail: [], pokes: [] },
      throttle: { ...state.throttle, pending: {} },
      recent: [],
    },
    effects: [
      { type: 'PersistMood', id: old.id, mood: state.mood },
      { type: 'CommitSwitch', id: to.character.id },
      { type: 'PersistActive', id: to.character.id },
    ],
  };
}

/**
 * The new one arrives at `pos`: walks back in from off stage the way the old one left, or poofs in. A poof arrival
 * stays under the cloud that is already running (`coverUntil`, the same `Fx` stamp: the stage keeps its clock) and
 * ends with it — at once when the commit came late (the cloud is over); after a walk-off (a new pack without `walk`)
 * it starts a fresh whole cloud. The walk-in keeps its sampled end `x1` (what the stage shows last), which becomes
 * `pos.x` on arrival.
 */
function arrive(state: CoreState, walk: SwitchWalk | null, coverUntil: number | null, now: number): StepResult {
  const { x, y } = state.pos;
  if (walk === null || !state.character.anims.includes(WALK_ANIM)) {
    // Never past a whole cloud from now: a stamp left stale by a clock step back must not hold the newcomer.
    const fresh = now + SWITCH_POOF.coverMs;
    const until = coverUntil === null ? fresh : Math.min(coverUntil, fresh);
    return {
      state: {
        ...state,
        behavior: { kind: 'switch_in', mode: 'poof', since: now, until },
        wakeAt: Math.max(until, now),
      },
      effects: [showStill(state.character.idle, x, y), cover(until)],
    };
  }
  const dir = opposite(walk.dir);
  const { steps, stepDip } = walk;
  const x0 = x - dirSign(dir) * steps * stepDip;
  // The same expression `walkX` (shared/motion.ts) samples the last stride with, so the two agree bit for bit.
  const x1 = x0 + dirSign(dir) * steps * stepDip;
  const until = now + walkMs(steps);
  return {
    state: {
      ...state,
      facing: dir,
      behavior: { kind: 'switch_in', mode: 'walk', x0, x1, dir, steps, stepDip, since: now, until },
      wakeAt: until,
    },
    effects: [
      {
        type: 'Show',
        anim: WALK_ANIM,
        facing: dir,
        playback: 'fwd',
        motion: { kind: 'walk', x0, y, dir, steps, stepDip },
      },
    ],
  };
}

/** When the switch cover cloud of a poof on stage ends (D-33); null = no poof on stage. */
function coverUntilOf(behavior: CoreState['behavior']): number | null {
  if (behavior.kind === 'switch_out' && behavior.mode === 'poof') return behavior.coverUntil;
  if (behavior.kind === 'switch_in' && behavior.mode === 'poof') return behavior.until;
  return null;
}

/**
 * The cloud ends with the poof it hides (D-33): when a step leaves a poof `switch_*` for anything but its own next half
 * (a drag, a hide, a fall when the window went away) while the cloud still runs, it ends now (`Fx{poof, untilMs:
 * now}`: main drops it). The poof out → in keeps it (same stamp); a cloud already over needs nothing.
 */
export function coverCut(before: CoreState, after: CoreState, now: number): readonly Effect[] {
  const until = coverUntilOf(before.behavior);
  if (until === null || until <= now || coverUntilOf(after.behavior) !== null) return NOTHING;
  return [cover(now)];
}

/** Drops a still-loading request at its timeout (or after a clock step back); the current character stays. */
function expire(state: CoreState, now: number): StepResult {
  const waiting = state.switching;
  if (waiting?.kind !== 'loading' || !loadExpired(waiting, now)) return { state, effects: NOTHING };
  return { state: { ...state, switching: null }, effects: [abort(waiting.id, 'timeout')] };
}

/** Moves the transition on at its deadline (each phase stamped at `now`, as travel does). */
function advanceBehavior(state: CoreState, now: number): StepResult {
  const { behavior, pos } = state;
  if (behavior.kind === 'switch_out' && now >= behavior.until) {
    if (behavior.mode === 'walk' && behavior.leg === 'turn') {
      const { dir, steps, stepDip } = behavior;
      const until = now + walkMs(steps);
      return {
        state: { ...state, behavior: { ...behavior, leg: 'walk', since: now, until }, wakeAt: until },
        effects: [
          {
            type: 'Show',
            anim: WALK_ANIM,
            facing: dir,
            playback: 'fwd',
            motion: { kind: 'walk', x0: pos.x, y: pos.y, dir, steps, stepDip },
          },
        ],
      };
    }
    const committed = commitTo(state, behavior.to);
    const arrived =
      behavior.mode === 'walk'
        ? arrive(committed.state, behavior, null, now)
        : arrive(committed.state, null, behavior.coverUntil, now);
    return { state: arrived.state, effects: [...committed.effects, ...arrived.effects] };
  }
  if (behavior.kind === 'switch_in' && now >= behavior.until) {
    if (behavior.mode === 'walk') return turnBack(state, behavior.dir, behavior.x1, now);
    const anim = state.character.idle;
    return {
      state: { ...state, behavior: { kind: 'idle', anim, since: now, until: null }, wakeAt: now },
      effects: [showStill(anim, pos.x, pos.y)],
    };
  }
  return { state, effects: NOTHING };
}

/**
 * At a deadline: a still-loading request times out (`AbortSwitch: timeout`), and the transition on stage moves on —
 * turn → walk off → commit → walk in → reversed turn (`core/travel.ts`) → front idle, or poof out → commit (under the
 * cover cloud) → poof in → idle at the cloud's end (`wakeAt = now`: the engine settles and picks what comes next). Anything not yet due is left as it is.
 */
export function advanceSwitch(state: CoreState, now: number): StepResult {
  const expired = expire(state, now);
  const advanced = advanceBehavior(expired.state, now);
  if (expired.effects.length === 0) return advanced;
  return { state: advanced.state, effects: [...expired.effects, ...advanced.effects] };
}

/**
 * A drag or a hide interrupts the transition (SPEC §4.4: «переривається drag-ом — тоді новий персонаж одразу в
 * руці»): whatever is ready commits at once — the target of a `switch_out` on stage, then a ready request still
 * waiting — and the new character is at rest at the spot (base idle, due now, nothing shown): the caller enters what
 * comes next (`drag`, `hidden`). Nothing ready: unchanged. A `switch_in` is already committed. Every caller must
 * replace the behaviour it returns: no `Show` is emitted.
 */
export function commitSwitchNow(state: CoreState, now: number): StepResult {
  const { behavior, switching } = state;
  const out: StepResult = behavior.kind === 'switch_out' ? commitTo(state, behavior.to) : { state, effects: NOTHING };
  const ready =
    switching?.kind === 'ready'
      ? commitTo({ ...out.state, switching: null }, { character: switching.character, mood: switching.mood })
      : out;
  return atRest(state, ready.state, out === ready ? out.effects : [...out.effects, ...ready.effects], now);
}

/**
 * The transition on stage ends at once without the hand (its window vanished): a `switch_out` commits its own target
 * only — a ready request still waiting is left for `settle` once the character stands again; a `switch_in` is already
 * committed. Same contract as `commitSwitchNow`: base idle, due now, no `Show`; the caller replaces the behaviour.
 */
export function commitLeaving(state: CoreState, now: number): StepResult {
  const { behavior } = state;
  if (behavior.kind !== 'switch_out') return { state, effects: NOTHING };
  const out = commitTo(state, behavior.to);
  return atRest(state, out.state, out.effects, now);
}

/** The committed character at rest (base idle, due now); unchanged when nothing committed. */
function atRest(before: CoreState, after: CoreState, effects: readonly Effect[], now: number): StepResult {
  if (after === before) return { state: before, effects: NOTHING };
  const anim = after.character.idle;
  return { state: { ...after, behavior: { kind: 'idle', anim, since: now, until: null }, wakeAt: now }, effects };
}
