// M1-17 review: the stage samples a frame-state's motion from its start stamp (`sinceMs`), so a stage that reloads
// mid-walk or mid-flight resumes where the character is, instead of restarting the walk or the flight.
import { describe, expect, it } from 'vitest';
import { framePosition, isNewer, motionNext, toStageClock } from '../../../src/renderer/stage/motion.ts';
import { samplePath, walkX, type Motion, type PathSegment } from '../../../src/shared/motion.ts';

const SINCE = 1_764_000_000_000;
const FPS = 10;

describe('framePosition', () => {
  it('a still frame stays put', () => {
    expect(framePosition({ motion: { kind: 'still', x: 5, y: 7 }, sinceMs: SINCE }, FPS, SINCE + 9_999)).toEqual({
      x: 5,
      y: 7,
    });
  });

  it('a walk counts strides from sinceMs, not from when the stage received it', () => {
    const motion: Extract<Motion, { kind: 'walk' }> = {
      kind: 'walk',
      x0: 100,
      y: 900,
      dir: 'left',
      steps: 40,
      stepDip: 6.4,
    };
    const at = (now: number) => framePosition({ motion, sinceMs: SINCE }, FPS, now);
    expect(at(SINCE)).toEqual({ x: 100, y: 900 });
    // A stage reloaded 1.25 s into the walk shows the 12th stride at once.
    expect(at(SINCE + 1_250)).toEqual({ x: walkX(motion, 1_250, FPS), y: 900 });
    expect(at(SINCE + 1_250).x).toBeCloseTo(100 - 12 * 6.4, 9);
    expect(at(SINCE + 60_000)).toEqual({ x: walkX(motion, 60_000, FPS), y: 900 }); // arrived: clamped to the end
    expect(at(SINCE - 500)).toEqual({ x: 100, y: 900 }); // a clock a little behind main's: the start
  });

  it('a flight samples its path at now − sinceMs, landing after the end', () => {
    const segments: PathSegment[] = [
      { durationMs: 400, x0: 0, y0: 0, vx: 100, vy: -200, gravity: 1000 },
      { durationMs: 300, x0: 40, y0: 0, vx: -50, vy: 200, gravity: 1000 },
    ];
    const at = (now: number) => framePosition({ motion: { kind: 'path', segments }, sinceMs: SINCE }, FPS, now);
    const point = (ms: number) => {
      const sample = samplePath(segments, ms);
      return { x: sample?.x, y: sample?.y };
    };
    expect(at(SINCE + 250)).toEqual(point(250));
    expect(at(SINCE + 550)).toEqual(point(550));
    expect(at(SINCE + 5_000)).toEqual(point(700));
    expect(at(SINCE + 250)).not.toEqual(at(SINCE)); // moving, not restarted
  });
});

describe('toStageClock (main stamps sinceMs with Date.now(); the stage animates on performance.now())', () => {
  it('converts a wall stamp to the monotonic clock once, keeping how long ago it was', () => {
    // Main stamped 1.25 s before the stage read its clocks: the start is 1.25 s before monotonic now.
    expect(toStageClock(SINCE, SINCE + 1_250, 40_000)).toBe(38_750);
    // A page that loaded after the snapshot gets a start before its own time origin: still the same elapsed time.
    expect(toStageClock(SINCE, SINCE + 90_000, 3_000)).toBe(-87_000);
  });

  it('a later wall-clock jump cannot move a converted start (the conversion is done at receipt)', () => {
    const start = toStageClock(SINCE, SINCE + 500, 10_000);
    expect(10_000 + 300 - start).toBe(800); // 300 ms of monotonic time later, whatever Date.now() says by then
  });
});

describe('motionNext (when the sprite next moves)', () => {
  const walk: Extract<Motion, { kind: 'walk' }> = { kind: 'walk', x0: 0, y: 900, dir: 'right', steps: 3, stepDip: 8 };

  it('a still pose never moves', () => {
    expect(motionNext({ kind: 'still', x: 1, y: 2 }, FPS, 0)).toEqual({ kind: 'rest' });
  });

  it('a walk moves on the next stride boundary until its last stride, then rests', () => {
    expect(motionNext(walk, FPS, 0)).toEqual({ kind: 'step', inMs: 100 });
    const mid = motionNext(walk, FPS, 130);
    expect(mid.kind).toBe('step');
    if (mid.kind === 'step') expect(mid.inMs).toBeCloseTo(70);
    expect(motionNext(walk, FPS, 300)).toEqual({ kind: 'rest' });
    expect(motionNext(walk, FPS, 5_000)).toEqual({ kind: 'rest' });
  });

  it('a flight moves continuously until it lands', () => {
    const segments: PathSegment[] = [{ durationMs: 400, x0: 0, y0: 0, vx: 100, vy: 0, gravity: 1000 }];
    expect(motionNext({ kind: 'path', segments }, FPS, 0)).toEqual({ kind: 'continuous' });
    expect(motionNext({ kind: 'path', segments }, FPS, 399)).toEqual({ kind: 'continuous' });
    expect(motionNext({ kind: 'path', segments }, FPS, 400)).toEqual({ kind: 'rest' });
  });
});

describe('isNewer (late or out-of-order frame-states are dropped by seq)', () => {
  it('takes the first snapshot and every later seq; drops a repeat or an older one', () => {
    expect(isNewer(0, undefined)).toBe(true);
    expect(isNewer(5, 4)).toBe(true);
    expect(isNewer(4, 4)).toBe(false);
    expect(isNewer(3, 4)).toBe(false);
  });
});
