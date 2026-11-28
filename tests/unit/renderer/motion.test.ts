// M1-17 review: the stage samples a frame-state's motion from its start stamp (`sinceMs`), so a stage that reloads
// mid-walk or mid-flight resumes where the character is, instead of restarting the walk or the flight.
import { describe, expect, it } from 'vitest';
import { framePosition } from '../../../src/renderer/stage/motion.ts';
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
