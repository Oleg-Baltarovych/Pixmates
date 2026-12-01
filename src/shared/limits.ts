// Pack, name and motion bounds (SPEC §5.1, §3.2), zod-free so the pure core and the stage renderer can use them
// without pulling zod in (`shared/pack.ts` and `shared/ipc.ts` build their schemas from these).
import { PHYSICS } from '../content/physics.ts';
import { WALK_TRAVEL } from '../content/stage.ts';
import { MS_PER_S } from './motion.ts';

export const PACK_LIMITS = {
  idMax: 64,
  textMax: 64,
  personaMax: 2000,
  frameMin: 8,
  frameMax: 256,
  framesMax: 64,
  fpsMax: 30,
  animationsMax: 64,
  fallbacksMax: 64,
  /** SPEC §5.1: ≤ 4096 px per texture side. */
  textureMax: 4096,
  /** `scaleRef` ≥ ¾ of the frame height (ADR 009 headroom ≈ 17 %; a tiny scaleRef would blow the sprite up). */
  scaleRefMinRatio: 0.75,
} as const;

/** Longest animation name `ANIM_NAME` (`shared/pack.ts`) admits: 32-char name + `:` + 32-char namespace part. */
export const ANIM_NAME_MAX = 65;

/**
 * |x|, |y| of any point or work-area side, DIP: the bound the core checks its input against (`INPUT_LIMITS.coordDip`)
 * and the IPC contracts admit (plan M1 IPC `drag-end`), so whatever passes IPC is not refused by the core.
 */
export const COORD_MAX_DIP = 16_384;

/** Largest integer sprite scale (`stage:characters`): a sanity cap far above any real clamp (`MAX_HEIGHT_FRACTION`). */
export const SCALE_MAX = 32;

/** Display scale factors Windows offers (100 %–500 %); with `SCALE_MAX` they bound the DIP per art px of any world. */
export const SCALE_FACTOR_RANGE = { min: 1, max: 5 } as const;

/** DIP per art px (`artPxDipOf` = scale / scaleFactor) at the smallest and the largest sprite. */
const ART_PX_DIP = { min: 1 / SCALE_FACTOR_RANGE.max, max: SCALE_MAX / SCALE_FACTOR_RANGE.min } as const;

/**
 * Bounds of a `stage:frame-state` motion (M1-17 review), derived from the content numbers the core plans with, at the
 * extreme DIP per art px in a work area of `COORD_MAX_DIP` (test: tests/unit/shared/motion-limits.test.ts plans real
 * extreme flights and walks and parses them). Zod-free: the stage renderer reads `flingMax` (M1-28).
 */
export const MOTION_LIMITS = {
  /**
   * |vx|, |vy| of a `drag-end` fling, DIP/s: a sanity cap above the fastest throw physics keeps (`flingMaxArtS` at the
   * largest sprite, 51 200). The contract scales a larger one down to it, keeping its direction (`capFling`).
   */
  flingMax: 131_072,
  /** A flight has at most `maxBounces` bounce segments plus the final drop (`core/physics.ts` `planFlight`). */
  pathSegmentsMax: PHYSICS.maxBounces + 1,
  /** Gravity along a flight, DIP/s²: `gravityArtS2` at the largest sprite. */
  gravityMax: PHYSICS.gravityArtS2 * ART_PX_DIP.max,
  /** |v| along a flight, DIP/s: the fastest fling plus a full-height drop (v² ≤ v0² + 2·g·h), largest sprite. */
  speedMax: Math.ceil(
    Math.hypot(
      PHYSICS.flingMaxArtS * ART_PX_DIP.max,
      Math.sqrt(2 * PHYSICS.gravityArtS2 * ART_PX_DIP.max * COORD_MAX_DIP),
    ),
  ),
  /**
   * One flight segment, ms: up and back down at the fastest fling plus a full-height drop from rest, at the weakest
   * gravity (smallest sprite); ≈ 9.6 s.
   */
  segmentMsMax: Math.ceil(
    MS_PER_S *
      ((2 * PHYSICS.flingMaxArtS) / PHYSICS.gravityArtS2 +
        Math.sqrt((2 * COORD_MAX_DIP) / (PHYSICS.gravityArtS2 * ART_PX_DIP.min))),
  ),
  /** DIP per walk stride: `WALK_TRAVEL.pxPerFrame` at the largest sprite. */
  stepDipMax: WALK_TRAVEL.pxPerFrame * ART_PX_DIP.max,
  /** Whole walk strides in one `Show`: a work-area-wide walk at the smallest stride. */
  walkStepsMax: Math.ceil(COORD_MAX_DIP / (WALK_TRAVEL.pxPerFrame * ART_PX_DIP.min)),
  /** Absolute times (`Date.now()` ms): the largest valid JS date. */
  timeMax: 8.64e15,
} as const;

/**
 * A fling scaled down, direction kept, so neither axis exceeds `MOTION_LIMITS.flingMax` (finite input; the contract
 * refuses non-finite). The `stage:input` contract applies it, and the stage before sending (M1-28).
 */
export function capFling(vx: number, vy: number): { readonly vx: number; readonly vy: number } {
  const max = MOTION_LIMITS.flingMax;
  const larger = Math.max(Math.abs(vx), Math.abs(vy));
  if (larger <= max) return { vx, vy };
  const clamp = (v: number): number => Math.min(max, Math.max(-max, (v / larger) * max));
  return { vx: clamp(vx), vy: clamp(vy) };
}

/** AI worker port bounds (`shared/ai-worker.ts`, ADR 017 §2): worker messages are untrusted for main. */
export const AI_WORKER_LIMITS = {
  /** Longest duration a worker may report, ms (a cold start or build beyond it is a broken worker, not a number). */
  msMax: 5 * 60_000,
  /** Most model instances `perf-load` builds (one per provider package, with room to grow). */
  perfModelsMax: 8,
} as const;
