// Fling velocity at a drop (M1-28, rules/render.md «fling velocity is measured over the last ~100 ms»). Pure: the
// stage feeds the drag's pointer moves in and reads the velocity once at release; physics (core) decides the flight.
import { FLING } from '../../content/stage.ts';
import { capFling } from '../../shared/limits.ts';
import { MS_PER_S } from '../../shared/motion.ts';

/** A pointer position during a drag (stage DIP) at its event time (`PointerEvent.timeStamp`, the stage clock). */
export interface DragPoint {
  readonly x: number;
  readonly y: number;
  readonly t: number;
}

const STILL = { vx: 0, vy: 0 } as const;

/**
 * The track with `point` appended, keeping only points inside `FLING.windowMs` of it (bounded memory). A point stamped
 * before the newest one (out of order) starts the track over: its age relative to the others is unknown.
 */
export function trackPoint(track: readonly DragPoint[], point: DragPoint): readonly DragPoint[] {
  const newest = track.at(-1);
  if (newest !== undefined && point.t < newest.t) return [point];
  return [...track.filter((p) => point.t - p.t <= FLING.windowMs), point];
}

/**
 * Velocity (DIP/s) of a release at `now`: from the oldest to the newest point inside the last `FLING.windowMs`, zero
 * when fewer than two points are left or their span is under `FLING.minSpanMs`; capped to `MOTION_LIMITS.flingMax`
 * with its direction kept (`capFling`, as the contract does).
 */
export function flingVelocity(track: readonly DragPoint[], now: number): { readonly vx: number; readonly vy: number } {
  const recent = track.filter((p) => p.t <= now && now - p.t <= FLING.windowMs);
  const first = recent[0];
  const last = recent.at(-1);
  if (first === undefined || last === undefined) return STILL;
  const spanMs = last.t - first.t;
  if (spanMs < FLING.minSpanMs) return STILL;
  return capFling(((last.x - first.x) * MS_PER_S) / spanMs, ((last.y - first.y) * MS_PER_S) / spanMs);
}
