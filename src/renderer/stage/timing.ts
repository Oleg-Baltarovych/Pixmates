// The stage's frame clock (M1-27, SPEC §3.3): which frame of a strip shows `elapsedMs` after the animation started,
// and how long until it changes. Frames come from elapsed time, never from counting timer ticks, so a late timer, a
// reload or a hidden stretch lands on the right frame. Pure.
import { framesAt, MS_PER_S } from '../../shared/motion.ts';

export interface Strip {
  readonly frames: number;
  readonly loop: boolean;
}

export interface FpsCaps {
  readonly max: number;
  readonly byAnim: Readonly<Record<string, number>>;
}

/** The rate `name` plays at: its authored `fps` within the stage budget (`content/stage.ts` `STAGE_FPS`). */
export function playFps(name: string, fps: number, caps: FpsCaps): number {
  const own = Object.hasOwn(caps.byAnim, name) ? caps.byAnim[name] : undefined; // pack names are data: own keys only
  return Math.min(fps, caps.max, own ?? fps);
}

/** Frames advanced so far, before wrapping or holding (a loop wraps; a one-shot holds its last frame). */
function shownIndex(strip: Strip, fps: number, elapsedMs: number): number {
  const k = framesAt(elapsedMs, fps);
  return strip.loop ? k % strip.frames : Math.min(k, strip.frames - 1);
}

/** Frame of `strip` at `elapsedMs`; `rev` runs it backwards (a reversed one-shot ends on frame 0, e.g. `turn` back). */
export function frameAt(strip: Strip, fps: number, elapsedMs: number, playback: 'fwd' | 'rev'): number {
  if (strip.frames <= 1) return 0;
  const index = shownIndex(strip, fps, elapsedMs);
  return playback === 'rev' ? strip.frames - 1 - index : index;
}

/** Ms until the frame changes after `elapsedMs`; null when it never does (one frame, or a one-shot at its end). */
export function nextFrameInMs(strip: Strip, fps: number, elapsedMs: number): number | null {
  if (strip.frames <= 1) return null;
  const k = framesAt(elapsedMs, fps);
  if (!strip.loop && k >= strip.frames - 1) return null;
  return ((k + 1) * MS_PER_S) / fps - elapsedMs;
}

/**
 * How long one dev-cycle step (`DEV_ANIM_CYCLE`, MA-33) lasts: `loops` loops of a loop; a one-shot plays once, then
 * holds its last frame for `loops − 1` more frames.
 */
export const devStepMs = (strip: Strip, fps: number, loops: number): number =>
  ((strip.loop ? loops * strip.frames : strip.frames + loops - 1) * MS_PER_S) / fps;
