// Cursor gestures (SPEC §4.3, plan M1-10): startle on a sharp pass near the character, petting by circling over it,
// poke on a click (a burst of pokes → worried). Pure: samples arrive stamped with main's receipt time as `now`;
// thresholds come from `content/cursor.ts`, holds, marks and cooldowns from `content/behavior.ts`.
// A detected gesture goes through the cooldown (`throttle.ts`) and the priority table (`priorities.ts`): it starts at
// once, waits in the dedup queue, or is dropped (`hidden`, `sleep`; waking is an M1-11 transition). The engine
// (M1-14) routes `pointer` / `pointer-leave` / `click` input here and, when a reaction ends, resumes and runs the next
// queued one through `enterReaction`. Petting's mood gain is M1-12.
import { CURSOR_REACTIONS, POKE_BURST_SHOW, REACTION_COOLDOWN_MS } from '../content/behavior.ts';
import { CURSOR_TRAIL, PETTING, POKE, STARTLE, type CursorAnims } from '../content/cursor.ts';
import { SPRITE_FRAME_HEIGHT_ART, SPRITE_FRAME_WIDTH_ART } from '../content/desktop.ts';
import { arbitrate, rowOf } from './behavior/priorities.ts';
import { enqueue, fire, reactionVerdict } from './behavior/throttle.ts';
import { runsAt } from './clock.ts';
import type { Point } from './physics.ts';
import { artPxDipOf } from './surfaces.ts';
import { travelX } from './travel.ts';
import type {
  AnimName,
  Behavior,
  CoreState,
  CursorReaction,
  CursorSample,
  Effect,
  FxMark,
  Resume,
  StepResult,
} from './types.ts';

/** Per-character cursor content (persona poke anim M1-15, vampire startle override M1-32). */
export interface CursorContext {
  readonly anims: CursorAnims;
}

const MS_PER_S = 1_000;
const FULL_TURN = 2 * Math.PI;
const NOTHING: readonly Effect[] = [];

/** The sprite frame where the character is at `now`: its centre and its box (foot pivot at the bottom middle). */
interface Body {
  readonly centre: Point;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  /** DIP per art px. */
  readonly artDip: number;
}

function bodyAt(state: CoreState, now: number): Body {
  const artDip = artPxDipOf(state.world);
  const x = travelX(state, now);
  const { y } = state.pos;
  const half = (SPRITE_FRAME_WIDTH_ART * artDip) / 2;
  const height = SPRITE_FRAME_HEIGHT_ART * artDip;
  return { centre: { x, y: y - height / 2 }, left: x - half, right: x + half, top: y - height, bottom: y, artDip };
}

const inside = (body: Body, p: Point): boolean =>
  p.x >= body.left && p.x < body.right && p.y >= body.top && p.y < body.bottom;

/** Squared distance from `c` to the segment `a`–`b`. */
function segmentDistanceSq(a: Point, b: Point, c: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.min(1, Math.max(0, ((c.x - a.x) * dx + (c.y - a.y) * dy) / lengthSq));
  const px = a.x + t * dx - c.x;
  const py = a.y + t * dy - c.y;
  return px * px + py * py;
}

/**
 * A sharp pass: from the newest earlier sample `minSpanMs`…`maxSpanMs` old to `sample`, faster than `speedDipS`, on a
 * path that comes within `nearArt` of the body centre. Compared without division, so the threshold is exact.
 */
function isStartle(trail: readonly CursorSample[], sample: CursorSample, body: Body): boolean {
  let from: CursorSample | undefined;
  for (let i = trail.length - 1; i >= 0 && from === undefined; i -= 1) {
    const s = trail[i];
    if (s !== undefined && sample.at - s.at >= STARTLE.minSpanMs && sample.at - s.at <= STARTLE.maxSpanMs) from = s;
  }
  if (from === undefined) return false;
  const dx = sample.x - from.x;
  const dy = sample.y - from.y;
  const spanMs = sample.at - from.at;
  const fast = (dx * dx + dy * dy) * MS_PER_S * MS_PER_S > STARTLE.speedDipS * STARTLE.speedDipS * spanMs * spanMs;
  const near = STARTLE.nearArt * body.artDip;
  return fast && segmentDistanceSq(from, sample, body.centre) <= near * near;
}

/** An angle difference wrapped into (−π, π]: the shorter way round. */
function wrapAngle(delta: number): number {
  if (delta > Math.PI) return delta - FULL_TURN;
  if (delta <= -Math.PI) return delta + FULL_TURN;
  return delta;
}

/**
 * Full turns around the body centre over the unbroken run of samples, newest backwards, that are inside the sprite
 * frame and inside the petting window; samples within `minRadiusArt` of the centre are skipped. Each sample is
 * measured against the body where it stood at that sample's time, so circling a walker counts.
 */
function pettingTurns(state: CoreState, trail: readonly CursorSample[], now: number): number {
  let total = 0;
  let next: { readonly angle: number } | undefined;
  for (let i = trail.length - 1; i >= 0; i -= 1) {
    const s = trail[i];
    if (s === undefined || !runsAt(now, s.at, PETTING.windowMs)) break;
    const body = bodyAt(state, s.at);
    if (!inside(body, s)) break;
    const dx = s.x - body.centre.x;
    const dy = s.y - body.centre.y;
    if (Math.hypot(dx, dy) < PETTING.minRadiusArt * body.artDip) continue;
    const angle = Math.atan2(dy, dx);
    if (next !== undefined) total += wrapAngle(next.angle - angle);
    next = { angle };
  }
  return Math.abs(total) / FULL_TURN;
}

/** What a reaction entered from `behavior` returns to: a resting state as it is; walk, turn and the rest → base idle. */
function resumeOf(behavior: Behavior, idle: AnimName): Resume {
  switch (behavior.kind) {
    case 'idle':
      return { kind: 'idle', anim: behavior.anim };
    case 'sit_edge':
      return { kind: 'sit_edge' };
    case 'activity':
      return { kind: 'activity', id: behavior.id, anim: behavior.anim };
    case 'react':
      return behavior.resume;
    case 'turn':
    case 'walk':
    case 'drag':
    case 'fall':
    case 'land':
    case 'sleep':
    case 'menu':
    case 'switch_out':
    case 'switch_in':
    case 'hidden':
      return { kind: 'idle', anim: idle };
  }
}

/** Pokes inside the burst window at `now` (a poke stamped after `now`, clock stepped back, is out). */
const recentPokes = (pokes: readonly number[], now: number): readonly number[] =>
  pokes.filter((at) => runsAt(now, at, POKE.windowMs));

interface Show {
  readonly anim: AnimName;
  readonly holdMs: number;
  readonly fx: FxMark | null;
}

function showOf(state: CoreState, reaction: CursorReaction, now: number, ctx: CursorContext): Show {
  const burst = reaction === 'poked' && recentPokes(state.cursor.pokes, now).length >= POKE.burst;
  const anim = burst ? ctx.anims.pokeBurst : ctx.anims[reaction];
  const { holdMs, fx } = burst ? POKE_BURST_SHOW : CURSOR_REACTIONS[reaction];
  return { anim: state.character.anims.includes(anim) ? anim : state.character.idle, holdMs, fx };
}

/**
 * Enters `reaction` at `now` without asking: the caller has arbitrated and checked the cooldown (a live gesture here,
 * a dequeued one in the engine). Stops a walk at the live stride x, stamps the fire, wakes the core at the end.
 */
export function enterReaction(state: CoreState, reaction: CursorReaction, now: number, ctx: CursorContext): StepResult {
  const { anim, holdMs, fx } = showOf(state, reaction, now, ctx);
  const until = now + holdMs;
  const x = travelX(state, now);
  const { y } = state.pos;
  const effects: Effect[] = [{ type: 'Show', anim, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } }];
  if (fx !== null) effects.push({ type: 'Fx', mark: fx, untilMs: until });
  return {
    state: {
      ...state,
      pos: { ...state.pos, x },
      behavior: {
        kind: 'react',
        reaction,
        anim,
        resume: resumeOf(state.behavior, state.character.idle),
        since: now,
        until,
      },
      throttle: fire(state.throttle, reaction, now),
      wakeAt: until,
    },
    effects,
  };
}

/** A detected gesture: queued behind an equal or higher state, dropped in `hidden`/`sleep` or while cooling down. */
function request(state: CoreState, reaction: CursorReaction, now: number, ctx: CursorContext): StepResult {
  switch (arbitrate(state.behavior, 'cursor')) {
    case 'drop':
      return { state, effects: NOTHING };
    case 'defer':
      // Queued even while its kind cools down: the dequeue re-checks the cooldown (plan M1-05).
      return {
        state: { ...state, throttle: { ...state.throttle, pending: enqueue(state.throttle.pending, reaction, now) } },
        effects: NOTHING,
      };
    case 'preempt':
      return reactionVerdict(state.throttle.firedAt, reaction, now, REACTION_COOLDOWN_MS).ok
        ? enterReaction(state, reaction, now, ctx)
        : { state, effects: NOTHING };
  }
}

/**
 * A pointer sample near the character (main sends them only while near). Kept in the bounded trail, then checked for
 * a startle (first) or a completed petting circle; a completed circle is used up (trail cleared). While dragged,
 * flung or landing the pointer is the hand, not a gesture: nothing is kept.
 */
export function onPointer(state: CoreState, point: Point, now: number, ctx: CursorContext): StepResult {
  if (rowOf(state.behavior) === 'drag') return { state, effects: NOTHING };
  const sample: CursorSample = { x: point.x, y: point.y, at: now };
  // A sample stamped after `now` (clock stepped back) has an unknown age: forget it.
  const earlier = state.cursor.trail.filter((s) => s.at <= now);
  const trail = [...earlier, sample].slice(-CURSOR_TRAIL.samples);
  const body = bodyAt(state, now);
  if (isStartle(earlier, sample, body)) return request(withTrail(state, trail), 'startle', now, ctx);
  if (pettingTurns(state, trail, now) >= PETTING.turns) return request(withTrail(state, []), 'petted', now, ctx);
  return { state: withTrail(state, trail), effects: NOTHING };
}

const withTrail = (state: CoreState, trail: readonly CursorSample[]): CoreState => ({
  ...state,
  cursor: { ...state.cursor, trail },
});

/** The pointer left the character's neighbourhood: the trail no longer describes one motion. */
export const onPointerLeave = (state: CoreState): StepResult => ({ state: withTrail(state, []), effects: NOTHING });

/** A click on the character: remembered for the burst (at most `POKE.burst`, inside its window), then `poked`. */
export function onPoke(state: CoreState, now: number, ctx: CursorContext): StepResult {
  if (rowOf(state.behavior) === 'drag') return { state, effects: NOTHING };
  const pokes = [...recentPokes(state.cursor.pokes, now), now].slice(-POKE.burst);
  return request({ ...state, cursor: { ...state.cursor, pokes } }, 'poked', now, ctx);
}
