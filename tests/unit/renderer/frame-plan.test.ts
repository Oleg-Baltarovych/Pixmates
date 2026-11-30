// M1-27 review: what one stage refresh shows and when it wakes next. A pose the pack cannot show (no animation even
// after fallbacks) must stop everything, like a hidden actor: the ticker must not keep running after a flight.
import { describe, expect, it } from 'vitest';
import { planFrame, type PlanEntry } from '../../../src/renderer/stage/frame-plan.ts';
import type { Motion, PathSegment } from '../../../src/shared/motion.ts';

const CAPS = { max: 12, byAnim: { sleep: 2 } };
const WALK_FPS = 10;
const WALK = { frames: 8, fps: 10, loop: true, origin: { x: 0, y: 56 }, facing: 'right' } as const;
const ENTRY: PlanEntry = {
  frameSize: { w: 48, h: 56 },
  animations: {
    idle_a: { frames: 4, fps: 6, loop: true, origin: { x: 0, y: 0 } },
    walk: WALK,
    land: { frames: 1, fps: 10, loop: false, origin: { x: 0, y: 112 } },
  },
  fallbacks: {},
};
/** A pack without idle: `resolveAnim` finds nothing for any name it lacks. */
const NO_IDLE: PlanEntry = { ...ENTRY, animations: { walk: WALK } };
const FLIGHT: PathSegment[] = [{ durationMs: 400, x0: 10, y0: 20, vx: 100, vy: 0, gravity: 1000 }];

const pose = (anim: string, motion: Motion, start = 0) =>
  ({ anim, facing: 'front', playback: 'fwd', motion, start, rest: 'anchor' }) as const;
const plan = (entry: PlanEntry, p: ReturnType<typeof pose> | undefined, now: number, held = false) =>
  planFrame({ pose: p, visible: true, held, entry, now, caps: CAPS, walkFps: WALK_FPS });

describe('planFrame', () => {
  it('a flight is continuous (the ticker draws it) and samples its path', () => {
    const result = plan(ENTRY, pose('land', { kind: 'path', segments: FLIGHT }), 100);
    expect(result.kind).toBe('show');
    if (result.kind !== 'show') return;
    expect(result.continuous).toBe(true);
    expect(result.wakeInMs).toBeNull();
    expect(result.pivot?.x).toBeCloseTo(20);
  });

  it('a pose the pack cannot show stops everything: no ticker, no timer', () => {
    expect(plan(NO_IDLE, pose('fly', { kind: 'path', segments: FLIGHT }), 100)).toEqual({ kind: 'none' });
  });

  it('no pose or a hidden actor shows and wakes nothing', () => {
    expect(plan(ENTRY, undefined, 0)).toEqual({ kind: 'none' });
    expect(
      planFrame({
        pose: pose('idle_a', { kind: 'still', x: 0, y: 0 }),
        visible: false,
        held: false,
        entry: ENTRY,
        now: 0,
        caps: CAPS,
        walkFps: WALK_FPS,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('a looping idle wakes at its next frame; a held single frame wakes nothing', () => {
    const idle = plan(ENTRY, pose('idle_a', { kind: 'still', x: 5, y: 7 }), 50);
    expect(idle).toMatchObject({ kind: 'show', name: 'idle_a', index: 0, continuous: false, pivot: { x: 5, y: 7 } });
    if (idle.kind === 'show') expect(idle.wakeInMs).toBe(Math.ceil(1000 / 6 - 50));
    expect(plan(ENTRY, pose('land', { kind: 'still', x: 0, y: 0 }), 50)).toMatchObject({ wakeInMs: null });
  });

  it('a walk faced against its authored side is mirrored; a held actor keeps its pivot', () => {
    const left = {
      ...pose('walk', { kind: 'walk', x0: 0, y: 0, dir: 'left', steps: 4, stepDip: 2 }),
      facing: 'left' as const,
    };
    const result = planFrame({ pose: left, visible: true, held: true, entry: ENTRY, now: 0, caps: CAPS, walkFps: 10 });
    expect(result).toMatchObject({ kind: 'show', mirrored: true, pivot: undefined, rect: { y: 56, mirrored: true } });
  });
});
