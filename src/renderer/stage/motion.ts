// Where the sprite stands at `now` for a `stage:frame-state` snapshot (M1-17 review): the motion is sampled from its
// start stamp `sinceMs` (main's `Date.now()` at the `Show`, the same wall clock the stage reads), so a stage that
// reloads mid-walk or mid-flight resumes where the character is. Pure, zod-free: the core's own samplers.
import type { PayloadOf } from '../../shared/ipc.ts';
import { samplePath, walkX } from '../../shared/motion.ts';

type FrameState = PayloadOf<'stage:frame-state'>;

export interface StagePoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Foot pivot (overlay DIP) of `frame` at `now` (ms, `Date.now()`); `walkFps` = the walk animation's fps, which the
 * core plans strides with (`WALK_TRAVEL.fps`, kept equal by a rig test). A `now` before `sinceMs` (clock skew) is the
 * start; after the end, the arrival or the landing.
 */
export function framePosition(frame: Pick<FrameState, 'motion' | 'sinceMs'>, walkFps: number, now: number): StagePoint {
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
