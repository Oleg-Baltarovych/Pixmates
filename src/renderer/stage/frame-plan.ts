// What one stage refresh shows (M1-27, review fix): the frame of the pose at `now`, its mirror and pivot, and when
// the stage must look again — on its frame timer, on every tick (a flight), or never. A pose that cannot be shown (no
// pose, hidden, or no animation even after fallbacks) is one case, `none`: nothing runs for it, so the ticker can
// never stay on after a flight that resolves to nothing. Pure (no Pixi): `main.ts` applies the plan.
import { resolveAnim } from '../../shared/anim.ts';
import type { Facing } from '../../shared/pack.ts';
import type { Pose } from './actor.ts';
import { needsMirror } from './facing.ts';
import type { FrameRect } from './hit-test.ts';
import { framePosition, motionNext, type StagePoint } from './motion.ts';
import { frameAt, nextFrameInMs, playFps, type FpsCaps } from './timing.ts';

/** The part of a `stage:characters` entry a refresh reads. */
export interface PlanEntry {
  readonly frameSize: { readonly w: number; readonly h: number };
  readonly animations: Readonly<
    Record<
      string,
      {
        readonly frames: number;
        readonly fps: number;
        readonly loop: boolean;
        readonly origin: { readonly x: number; readonly y: number };
        readonly facing?: Facing | undefined;
      }
    >
  >;
  readonly fallbacks: Readonly<Record<string, string>>;
}

export interface PlanInput {
  readonly pose: Pose | undefined;
  readonly visible: boolean;
  /** The pointer owns the pivot: the plan leaves it where it is. */
  readonly held: boolean;
  readonly entry: PlanEntry;
  /** Stage clock, like `pose.start`. */
  readonly now: number;
  readonly caps: FpsCaps;
  readonly walkFps: number;
}

export type FramePlan =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'show';
      /** The resolved animation and the frame of it to show. */
      readonly name: string;
      readonly index: number;
      readonly mirrored: boolean;
      readonly rect: FrameRect;
      /** The foot pivot now; undefined while held. */
      readonly pivot: StagePoint | undefined;
      /** A flight: the ticker redraws every tick (no timer). */
      readonly continuous: boolean;
      /** Ms until the next frame or stride (≥ 1, whole); null = nothing changes until a new pose. */
      readonly wakeInMs: number | null;
    };

export function planFrame(input: PlanInput): FramePlan {
  const { pose, entry, now } = input;
  if (!pose || !input.visible) return { kind: 'none' };
  // Main resolves fallbacks already; resolving again never crashes on a name this pack lacks (rules/render.md).
  const name = resolveAnim(pose.anim, entry);
  const anim = name === undefined ? undefined : entry.animations[name];
  if (name === undefined || !anim) return { kind: 'none' };
  const fps = playFps(name, anim.fps, input.caps);
  const elapsed = now - pose.start;
  const index = frameAt(anim, fps, elapsed, pose.playback);
  const mirrored = needsMirror(anim.facing, pose.facing);
  const { w, h } = entry.frameSize;
  const moves = motionNext(pose.motion, input.walkFps, elapsed);
  const continuous = moves.kind === 'continuous';
  const delays = [nextFrameInMs(anim, fps, elapsed), moves.kind === 'step' ? moves.inMs : null].filter(
    (ms): ms is number => ms !== null,
  );
  return {
    kind: 'show',
    name,
    index,
    mirrored,
    rect: { x: anim.origin.x + index * w, y: anim.origin.y, w, h, mirrored },
    pivot: input.held ? undefined : framePosition({ motion: pose.motion, sinceMs: pose.start }, input.walkFps, now),
    continuous,
    // A flight is drawn by the ticker; a held still pose wakes nothing (idle CPU, ADR 007).
    wakeInMs: continuous || delays.length === 0 ? null : Math.max(1, Math.ceil(Math.min(...delays))),
  };
}
