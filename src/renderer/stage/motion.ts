// Where the sprite stands for a `stage:frame-state` snapshot (M1-17 review, M1-27). Clock (M1-27 decision): main
// stamps `sinceMs` with its `Date.now()` at the `Show`; the stage converts it once, at receipt, to its monotonic
// `performance.now()` (`toStageClock`) and animates on that clock only, so a wall-clock change (NTP, DST, user) after
// receipt cannot jump a walk, while a stage that reloads mid-walk or mid-flight still resumes where the character is
// (the elapsed time since main's stamp is kept). Main and the stage share the machine's wall clock, so the one
// conversion is exact up to the IPC latency. Pure, zod-free: the core's own samplers.
import { pathDurationMs, samplePath, walkStepsAt, walkX, MS_PER_S, type Motion } from '../../shared/motion.ts';

export interface StagePoint {
  readonly x: number;
  readonly y: number;
}

/**
 * `sinceWallMs` (main's `Date.now()`) on the stage's monotonic clock, from one reading of both clocks at receipt
 * (`wallNowMs` = `Date.now()`, `monoNowMs` = `performance.now()`). May be negative (stamped before the page loaded).
 */
export const toStageClock = (sinceWallMs: number, wallNowMs: number, monoNowMs: number): number =>
  monoNowMs - (wallNowMs - sinceWallMs);

/** Is a snapshot with `seq` newer than the last one applied? A late, repeated or out-of-order one is dropped. */
export const isNewer = (seq: number, last: number | undefined): boolean => last === undefined || seq > last;

/**
 * Foot pivot (overlay DIP) of `frame` at `now`, with `sinceMs` and `now` on one clock (the stage passes its converted
 * start and `performance.now()`); `walkFps` = the walk animation's fps, which the core plans strides with
 * (`WALK_TRAVEL.fps`, kept equal by a rig test). A `now` before `sinceMs` (clock skew) is the start; after the end,
 * the arrival or the landing.
 */
export function framePosition(
  frame: { readonly motion: Motion; readonly sinceMs: number },
  walkFps: number,
  now: number,
): StagePoint {
  const { motion } = frame;
  const elapsedMs = Math.max(0, now - frame.sinceMs);
  switch (motion.kind) {
    case 'still':
      return { x: motion.x, y: motion.y };
    case 'walk':
      return { x: walkX(motion, elapsedMs, walkFps), y: motion.y };
    case 'path': {
      // The contract admits only non-empty paths, so the sample exists; the first point covers a broken caller.
      const sample = samplePath(motion.segments, elapsedMs);
      const start = motion.segments[0];
      return sample ? { x: sample.x, y: sample.y } : { x: start?.x0 ?? 0, y: start?.y0 ?? 0 };
    }
  }
}

/** When the sprite next moves: never (`rest`), on a stride boundary (`step`), or every rendered frame (`continuous`). */
export type MotionNext =
  { readonly kind: 'rest' } | { readonly kind: 'step'; readonly inMs: number } | { readonly kind: 'continuous' };

/** What `motion` does after `elapsedMs`: a walk steps until its last stride, a flight moves until it lands. */
export function motionNext(motion: Motion, walkFps: number, elapsedMs: number): MotionNext {
  switch (motion.kind) {
    case 'still':
      return { kind: 'rest' };
    case 'walk': {
      const taken = walkStepsAt(motion.steps, elapsedMs, walkFps);
      if (taken >= motion.steps) return { kind: 'rest' };
      return { kind: 'step', inMs: ((taken + 1) * MS_PER_S) / walkFps - Math.max(0, elapsedMs) };
    }
    case 'path':
      return elapsedMs < pathDurationMs(motion.segments) ? { kind: 'continuous' } : { kind: 'rest' };
  }
}
