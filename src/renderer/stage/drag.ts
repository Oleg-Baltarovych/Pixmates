// Drag lifecycle of the stage (M1-28 + review): press → drag (past `CLICK_SLOP_DIP`) → drop, or a click. Pure: the
// stage feeds pointer / window events in and carries out the effects (IPC, pointer capture, the stall timer, sprite
// placement). Every path that ends a moved drag sends exactly one `drag-end`, so the core is never left in `drag`.
import { CLICK_SLOP_DIP } from '../../content/stage.ts';
import { flingVelocity, trackPoint, type DragPoint } from './fling.ts';

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A press or a drag in progress on `actor`, held by one pointer. */
export interface DragState<A> {
  readonly actor: A;
  readonly pointerId: number;
  /** The press point minus the foot pivot: the pointer owns the pivot 1:1 from then on. */
  readonly dx: number;
  readonly dy: number;
  readonly startX: number;
  readonly startY: number;
  readonly moved: boolean;
  /** The foot pivot where the drag put the actor last (where a forced end drops it). */
  readonly pivot: Point;
  /** Recent moves the release fling is measured from (`fling.ts`). */
  readonly track: readonly DragPoint[];
}

export type DragEvent<A> =
  /** `pointerdown`: `actor` = the character under it (undefined: none), `pivot` its foot pivot now. */
  | {
      readonly type: 'down';
      readonly pointerId: number;
      readonly button: number;
      readonly x: number;
      readonly y: number;
      readonly t: number;
      readonly actor: A | undefined;
      readonly pivot: Point;
    }
  | {
      readonly type: 'move' | 'up';
      readonly pointerId: number;
      readonly x: number;
      readonly y: number;
      readonly t: number;
    }
  /** `pointercancel` / `lostpointercapture`. */
  | { readonly type: 'cancel'; readonly pointerId: number }
  /** The window lost focus, the stall timer fired, or the page is going away (HMR / pagehide). */
  | { readonly type: 'blur' | 'stall' | 'teardown' };

export type DragEffect<A> =
  /** Capture the pointer for the press. */
  | { readonly kind: 'capture'; readonly pointerId: number }
  /** (Re)start the stall timer (`DRAG_STALL_MS`); it comes back as a `stall` event. */
  | { readonly kind: 'arm-stall' }
  | { readonly kind: 'clear-stall' }
  /** The press became a drag: hold the actor, send `drag-start`. */
  | { readonly kind: 'drag-start'; readonly actor: A }
  /** Put the actor's foot pivot here. */
  | { readonly kind: 'follow'; readonly actor: A; readonly pivot: Point }
  | { readonly kind: 'drag-end'; readonly x: number; readonly y: number; readonly vx: number; readonly vy: number }
  | { readonly kind: 'click' }
  /**
   * The press or drag is over (not on teardown: the page is gone): release `pointerId`'s capture, re-check the hit at
   * `cursor` (the release point; undefined = keep the last known one).
   */
  | {
      readonly kind: 'end';
      readonly actor: A;
      readonly pointerId: number;
      readonly moved: boolean;
      readonly cursor: Point | undefined;
    };

export interface DragStep<A> {
  readonly state: DragState<A> | undefined;
  readonly effects: readonly DragEffect<A>[];
}

const NONE: readonly never[] = [];

/** The next state and what the stage does for `event`. */
export function stepDrag<A>(state: DragState<A> | undefined, event: DragEvent<A>): DragStep<A> {
  switch (event.type) {
    case 'down': {
      // One drag at a time (a second pointer or button); only a primary press on a character starts one.
      if (state || event.button !== 0 || event.actor === undefined) return { state, effects: NONE };
      const next: DragState<A> = {
        actor: event.actor,
        pointerId: event.pointerId,
        dx: event.x - event.pivot.x,
        dy: event.y - event.pivot.y,
        startX: event.x,
        startY: event.y,
        moved: false,
        pivot: event.pivot,
        track: [{ x: event.x, y: event.y, t: event.t }],
      };
      return { state: next, effects: [{ kind: 'capture', pointerId: event.pointerId }, { kind: 'arm-stall' }] };
    }
    case 'move': {
      if (state?.pointerId !== event.pointerId) return { state, effects: NONE };
      const moved = move(state, event);
      return { state: moved.state, effects: [{ kind: 'arm-stall' }, ...moved.effects] };
    }
    case 'up': {
      if (state?.pointerId !== event.pointerId) return { state, effects: NONE };
      const cursor = { x: event.x, y: event.y };
      if (!state.moved) {
        return { state: undefined, effects: [{ kind: 'clear-stall' }, { kind: 'click' }, endOf(state, cursor)] };
      }
      // The release point counts in the fling and is where the actor is dropped.
      const released = move(state, event);
      const fling = flingVelocity(released.state.track, event.t);
      return {
        state: undefined,
        effects: [
          { kind: 'clear-stall' },
          ...released.effects,
          { kind: 'drag-end', ...released.state.pivot, ...fling },
          endOf(released.state, cursor),
        ],
      };
    }
    case 'cancel':
      if (state?.pointerId !== event.pointerId) return { state, effects: NONE };
      return forcedEnd(state, true);
    case 'blur':
    case 'stall':
    case 'teardown':
      if (!state) return { state, effects: NONE };
      return forcedEnd(state, event.type !== 'teardown');
  }
}

/** A move of the holding pointer: past the slop the press becomes a drag; a drag follows the pointer 1:1. */
function move<A>(state: DragState<A>, p: DragPoint): { state: DragState<A>; effects: DragEffect<A>[] } {
  const effects: DragEffect<A>[] = [];
  let moved = state.moved;
  if (!moved && Math.hypot(p.x - state.startX, p.y - state.startY) >= CLICK_SLOP_DIP) {
    moved = true;
    effects.push({ kind: 'drag-start', actor: state.actor });
  }
  if (!moved) return { state, effects };
  const pivot = { x: p.x - state.dx, y: p.y - state.dy };
  effects.push({ kind: 'follow', actor: state.actor, pivot });
  return { state: { ...state, moved, pivot, track: trackPoint(state.track, p) }, effects };
}

/**
 * A drag without a valid release (cancelled, capture lost, focus lost, stalled, page going away): dropped at its last
 * pivot with zero fling. A press that never moved just ends: no drag-end, no click. On teardown there is no `end`
 * (no capture or hit work on a page that is going away).
 */
function forcedEnd<A>(state: DragState<A>, withEnd: boolean): DragStep<A> {
  const effects: DragEffect<A>[] = [{ kind: 'clear-stall' }];
  if (state.moved) effects.push({ kind: 'drag-end', ...state.pivot, vx: 0, vy: 0 });
  if (withEnd) effects.push(endOf(state, undefined));
  return { state: undefined, effects };
}

const endOf = <A>(state: DragState<A>, cursor: Point | undefined): DragEffect<A> => ({
  kind: 'end',
  actor: state.actor,
  pointerId: state.pointerId,
  moved: state.moved,
  cursor,
});
