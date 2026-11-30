// M1-27: the stage's frame clock. A frame-state names an animation and its start; the stage shows the frame for the
// elapsed time (never by counting timer ticks), so a late timer, a reload or a hidden stretch lands on the right frame.
import { describe, expect, it } from 'vitest';
import { STAGE_FPS, WALK_TRAVEL } from '../../../src/content/stage.ts';
import { devStepMs, frameAt, nextFrameInMs, playFps } from '../../../src/renderer/stage/timing.ts';

const LOOP = { frames: 8, loop: true } as const;
const ONCE = { frames: 4, loop: false } as const;

describe('playFps (fps policy, SPEC §3.3)', () => {
  it('plays an animation at its authored fps inside the budget', () => {
    expect(playFps('idle_a', 6, STAGE_FPS)).toBe(6);
    expect(playFps('walk', 10, STAGE_FPS)).toBe(10);
  });

  it('caps the frame rate: never above the idle budget, sleep at its own lower cap', () => {
    expect(playFps('idle_a', 30, { max: 12, byAnim: {} })).toBe(12);
    expect(playFps('sleep', 3, { max: 12, byAnim: { sleep: 2 } })).toBe(2);
    expect(playFps('sleep', 1, { max: 12, byAnim: { sleep: 2 } })).toBe(1);
    expect(STAGE_FPS.byAnim['sleep']).toBeLessThanOrEqual(2); // plan acceptance 6: ≤ 2 fps while asleep
  });

  it('never caps a walk below the stride rate: the foot would skate', () => {
    expect(STAGE_FPS.max).toBeGreaterThanOrEqual(WALK_TRAVEL.fps);
    expect(Object.hasOwn(STAGE_FPS.byAnim, 'walk')).toBe(false);
    expect(playFps('walk', WALK_TRAVEL.fps, STAGE_FPS)).toBe(WALK_TRAVEL.fps);
  });
});

describe('frameAt', () => {
  it('a loop advances one frame per 1000/fps ms and wraps', () => {
    expect(frameAt(LOOP, 10, 0, 'fwd')).toBe(0);
    expect(frameAt(LOOP, 10, 99, 'fwd')).toBe(0);
    expect(frameAt(LOOP, 10, 100, 'fwd')).toBe(1);
    expect(frameAt(LOOP, 10, 750, 'fwd')).toBe(7);
    expect(frameAt(LOOP, 10, 800, 'fwd')).toBe(0);
    expect(frameAt(LOOP, 10, 12_345, 'fwd')).toBe(123 % 8);
  });

  it('a one-shot holds its last frame', () => {
    expect(frameAt(ONCE, 10, 250, 'fwd')).toBe(2);
    expect(frameAt(ONCE, 10, 300, 'fwd')).toBe(3);
    expect(frameAt(ONCE, 10, 60_000, 'fwd')).toBe(3);
  });

  it('reverse playback runs the strip backwards: a one-shot ends on frame 0 (turn back to front)', () => {
    expect(frameAt(ONCE, 10, 0, 'rev')).toBe(3);
    expect(frameAt(ONCE, 10, 100, 'rev')).toBe(2);
    expect(frameAt(ONCE, 10, 60_000, 'rev')).toBe(0);
    expect(frameAt(LOOP, 10, 100, 'rev')).toBe(6);
    expect(frameAt(LOOP, 10, 800, 'rev')).toBe(7);
  });

  it('a time before the start (clock skew) shows the first frame', () => {
    expect(frameAt(LOOP, 10, -40, 'fwd')).toBe(0);
    expect(frameAt(ONCE, 10, -40, 'rev')).toBe(3);
  });

  it('lands on the exact frame at an epoch-scale boundary a few ulps short', () => {
    const since = 1_800_000_000_000.37;
    expect(frameAt(LOOP, 10, since + 300 - since, 'fwd')).toBe(3);
  });

  it('a single-frame strip is always frame 0', () => {
    expect(frameAt({ frames: 1, loop: true }, 6, 5_000, 'fwd')).toBe(0);
    expect(frameAt({ frames: 1, loop: false }, 6, 5_000, 'rev')).toBe(0);
  });
});

describe('nextFrameInMs (the stage timer sleeps until the frame changes)', () => {
  it('a loop: the time to the next frame boundary', () => {
    expect(nextFrameInMs(LOOP, 10, 0)).toBeCloseTo(100);
    expect(nextFrameInMs(LOOP, 10, 130)).toBeCloseTo(70);
    expect(nextFrameInMs(LOOP, 10, 790)).toBeCloseTo(10); // wraps to frame 0
  });

  it('a held pose wakes nothing: a finished one-shot and a single frame are still', () => {
    expect(nextFrameInMs(ONCE, 10, 250)).toBeCloseTo(50);
    expect(nextFrameInMs(ONCE, 10, 300)).toBeNull();
    expect(nextFrameInMs(ONCE, 10, 60_000)).toBeNull();
    expect(nextFrameInMs({ frames: 1, loop: true }, 6, 0)).toBeNull();
  });

  it('is always positive while the strip still moves', () => {
    for (let ms = -30; ms < 1_000; ms += 3.7) {
      const next = nextFrameInMs(LOOP, 6, ms);
      expect(next).not.toBeNull();
      expect(next).toBeGreaterThan(0);
      expect(frameAt(LOOP, 6, ms + (next ?? 0), 'fwd')).not.toBe(frameAt(LOOP, 6, ms, 'fwd'));
    }
  });
});

describe('devStepMs (dev lineup cycle, MA-33: a step lasts its loops)', () => {
  it('a loop step lasts loops × frames frames', () => {
    expect(devStepMs(LOOP, 10, 2)).toBeCloseTo(1_600);
  });
  it('a one-shot plays once, then holds its last frame for the remaining counts', () => {
    // turn: 2 frames at 10 fps, 3 counts → 2 frames + 2 held frames (as the MA-33 cycle timed it).
    expect(devStepMs({ frames: 2, loop: false }, 10, 3)).toBeCloseTo(400);
    expect(devStepMs(ONCE, 10, 1)).toBeCloseTo(400);
  });
});
