// M1-17 review: the frame-state motion bounds are derived from content (PHYSICS, WALK_TRAVEL) and the world's scale
// range; real extreme flights and walks planned by the core must fit them, so no core `Show` is ever refused by IPC.
import { describe, expect, it } from 'vitest';
import { PHYSICS } from '../../../src/content/physics.ts';
import { WALK_TRAVEL } from '../../../src/content/stage.ts';
import { clampFling, planFlight } from '../../../src/core/physics.ts';
import { planStride, surfaceSpan } from '../../../src/core/travel.ts';
import type { World } from '../../../src/core/types.ts';
import { CHANNEL, IPC, LIMITS } from '../../../src/shared/ipc.ts';
import { COORD_MAX_DIP, SCALE_FACTOR_RANGE, SCALE_MAX } from '../../../src/shared/limits.ts';
import type { Motion } from '../../../src/shared/motion.ts';
import { makeWorld } from '../../fixtures/core-state.ts';

const frameState = IPC[CHANNEL.stageFrameState].payload;
const snapshot = (motion: Motion) => ({
  seq: 1,
  key: 'pixmates.maid',
  anim: 'fall',
  facing: 'front',
  playback: 'fwd',
  motion,
  sinceMs: 1_764_000_000_000,
  fx: [],
  visible: true,
  rest: 'anchor',
});

/** The smallest and the largest DIP per art px the stage can show: scale 1 at 500 %, scale 32 at 100 %. */
const EXTREMES: readonly World[] = [
  makeWorld({ scale: 1, scaleFactor: SCALE_FACTOR_RANGE.max }),
  makeWorld({ scale: SCALE_MAX, scaleFactor: SCALE_FACTOR_RANGE.min }),
].map((world) => ({ ...world, workArea: { width: COORD_MAX_DIP, height: COORD_MAX_DIP } }));

const artPxMax = SCALE_MAX / SCALE_FACTOR_RANGE.min;
const artPxMin = 1 / SCALE_FACTOR_RANGE.max;

describe('motion limits vs content', () => {
  it('hold the physics and walk numbers at the largest DIP per art px', () => {
    expect(LIMITS.flingMax).toBeGreaterThanOrEqual(PHYSICS.flingMaxArtS * artPxMax);
    expect(LIMITS.gravityMax).toBeGreaterThanOrEqual(PHYSICS.gravityArtS2 * artPxMax);
    // A full-height drop after the fastest fling (energy: v² ≤ v0² + 2·g·h).
    const fastest = Math.hypot(
      PHYSICS.flingMaxArtS * artPxMax,
      Math.sqrt(2 * PHYSICS.gravityArtS2 * artPxMax * COORD_MAX_DIP),
    );
    expect(LIMITS.speedMax).toBeGreaterThanOrEqual(fastest);
    expect(LIMITS.stepDipMax).toBeGreaterThanOrEqual(WALK_TRAVEL.pxPerFrame * artPxMax);
    expect(LIMITS.pathSegmentsMax).toBe(PHYSICS.maxBounces + 1);
  });

  it('hold the slowest flight segment and the longest walk at the smallest DIP per art px', () => {
    // Up and back down at the fastest fling, then a full-height drop from rest, at the weakest gravity.
    const longestS =
      (2 * PHYSICS.flingMaxArtS) / PHYSICS.gravityArtS2 +
      Math.sqrt((2 * COORD_MAX_DIP) / (PHYSICS.gravityArtS2 * artPxMin));
    expect(LIMITS.segmentMsMax).toBeGreaterThanOrEqual(longestS * 1000);
    expect(LIMITS.walkStepsMax).toBeGreaterThanOrEqual(COORD_MAX_DIP / (WALK_TRAVEL.pxPerFrame * artPxMin));
  });
});

describe('core-planned extreme motion fits the frame-state contract', () => {
  const max = LIMITS.flingMax;
  const throws = [
    { from: { x: COORD_MAX_DIP / 2, y: 0 }, v: { vx: 0, vy: 0 } }, // drop from the very top
    { from: { x: COORD_MAX_DIP / 2, y: COORD_MAX_DIP }, v: { vx: 0, vy: -max } }, // straight up from the floor
    { from: { x: COORD_MAX_DIP / 2, y: COORD_MAX_DIP / 2 }, v: { vx: 0, vy: -max } }, // up from mid-height
    { from: { x: 0, y: 0 }, v: { vx: max, vy: max } }, // corner to corner, down
    { from: { x: COORD_MAX_DIP, y: COORD_MAX_DIP }, v: { vx: -max, vy: -max } }, // bounces off wall and ceiling
    { from: { x: 0, y: COORD_MAX_DIP / 3 }, v: { vx: max, vy: 0 } }, // flat across
  ];

  it.each(EXTREMES.map((world) => [`scale ${String(world.scale)} @ ${String(world.scaleFactor)}`, world] as const))(
    'flights at %s',
    (_, world) => {
      for (const { from, v } of throws) {
        const flight = planFlight(world, from, clampFling(v, world));
        expect(flight.segments.length).toBeGreaterThan(0);
        const result = frameState.safeParse(snapshot({ kind: 'path', segments: flight.segments }));
        expect(result.success, `${JSON.stringify({ from, v })}: ${JSON.stringify(result.error?.issues)}`).toBe(true);
      }
    },
  );

  it.each(EXTREMES.map((world) => [`scale ${String(world.scale)} @ ${String(world.scaleFactor)}`, world] as const))(
    'work-area-wide walks at %s',
    (_, world) => {
      const span = surfaceSpan({ kind: 'floor' }, world);
      for (const [x0, target] of [
        [span.left, span.right],
        [span.right - 1e-9, span.left],
      ] as const) {
        const stride = planStride(x0, target, world, span);
        expect(stride).not.toBeNull();
        if (!stride) return;
        const motion: Motion = {
          kind: 'walk',
          x0: stride.x0,
          y: world.workArea.height,
          dir: stride.dir,
          steps: stride.steps,
          stepDip: stride.stepDip,
        };
        const result = frameState.safeParse({ ...snapshot(motion), anim: 'walk' });
        expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
      }
    },
  );
});
