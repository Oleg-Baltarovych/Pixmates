import { describe, expect, it } from 'vitest';
import { FLING } from '../../../src/content/stage.ts';
import { flingVelocity, trackPoint, type DragPoint } from '../../../src/renderer/stage/fling.ts';
import { MOTION_LIMITS } from '../../../src/shared/limits.ts';

/** Feeds the points through `trackPoint` the way the stage does on every pointer move. */
const track = (points: readonly DragPoint[]): readonly DragPoint[] =>
  points.reduce<readonly DragPoint[]>((t, p) => trackPoint(t, p), []);

/** A straight drag: one point every `stepMs` from `t0`, moving (dx, dy) DIP per point. */
const line = (n: number, t0: number, stepMs: number, dx: number, dy: number): DragPoint[] =>
  Array.from({ length: n }, (_, i) => ({ x: 100 + i * dx, y: 200 + i * dy, t: t0 + i * stepMs }));

describe('fling velocity (M1-28, rules/render.md: the last ~100 ms of the drag)', () => {
  it('a steady drag gives its speed in DIP/s, direction kept', () => {
    // 8 ms per move (≈ 125 Hz mouse), 4 DIP right and 2 DIP up per move = 500 / −250 DIP/s.
    const points = line(40, 1_000, 8, 4, -2);
    const last = points.at(-1);
    expect(last).toBeDefined();
    const v = flingVelocity(track(points), last?.t ?? 0);
    expect(v.vx).toBeCloseTo(500, 6);
    expect(v.vy).toBeCloseTo(-250, 6);
  });

  it('only the window counts: a slow start does not dilute a fast release', () => {
    const slow = line(50, 0, 10, 0.1, 0); // 10 DIP/s for 0.5 s
    const startX = slow.at(-1)?.x ?? 0;
    const fast = Array.from({ length: 20 }, (_, i) => ({ x: startX + (i + 1) * 20, y: 200, t: 500 + (i + 1) * 10 }));
    const v = flingVelocity(track([...slow, ...fast]), 700);
    expect(v.vx).toBeCloseTo(2_000, 6); // 20 DIP / 10 ms
    expect(v.vy).toBe(0);
  });

  it('keeps only the points inside the window (bounded memory)', () => {
    const t = track(line(1_000, 0, 1, 1, 0));
    expect(t.length).toBeLessThanOrEqual(FLING.windowMs + 1);
    expect(t.every((p) => p.t >= 999 - FLING.windowMs)).toBe(true);
  });

  it('a pointer held still before the release flings nothing', () => {
    const points = line(20, 0, 8, 10, 0);
    const lastMove = points.at(-1)?.t ?? 0;
    // Released FLING.windowMs + 50 ms after the last move: nothing in the window moved.
    expect(flingVelocity(track(points), lastMove + FLING.windowMs + 50)).toEqual({ vx: 0, vy: 0 });
  });

  it('a short hold inside the window before the release dilutes the fling (slower, not zero)', () => {
    // 1 250 DIP/s (10 DIP per 8 ms move) until t = 1 080, then held still for 50 ms and released there: the window
    // [1 030, 1 130] holds the moves from t = 1 032 (x 140) and the release point (x 200, added by the stage).
    const release = { x: 200, y: 200, t: 1_130 };
    const v = flingVelocity(track([...line(11, 1_000, 8, 10, 0), release]), release.t);
    expect(v.vx).toBeCloseTo(((200 - 140) * 1_000) / (1_130 - 1_032), 6); // ≈ 612 DIP/s
    expect(v.vx).toBeGreaterThan(0);
    expect(v.vx).toBeLessThan(1_250);
    expect(v.vy).toBe(0);
  });

  it('one point, no points or a span under minSpanMs give zero, never Infinity or NaN', () => {
    expect(flingVelocity([], 100)).toEqual({ vx: 0, vy: 0 });
    expect(flingVelocity(track([{ x: 1, y: 1, t: 100 }]), 100)).toEqual({ vx: 0, vy: 0 });
    // Two points at the same instant (coalesced events): zero duration.
    expect(
      flingVelocity(
        track([
          { x: 0, y: 0, t: 100 },
          { x: 50, y: 0, t: 100 },
        ]),
        100,
      ),
    ).toEqual({ vx: 0, vy: 0 });
    // A twitch shorter than minSpanMs is noise, not a throw.
    const twitch = track([
      { x: 0, y: 0, t: 100 },
      { x: 30, y: 0, t: 100 + FLING.minSpanMs - 1 },
    ]);
    expect(flingVelocity(twitch, 100 + FLING.minSpanMs - 1)).toEqual({ vx: 0, vy: 0 });
  });

  it('a throw past flingMax is scaled down with its direction kept (capFling)', () => {
    // 2 000 DIP in 20 ms on x, 1 000 on y = 100 000 / 50 000 DIP/s; then × 4 to pass the cap.
    const points = [
      { x: 0, y: 0, t: 0 },
      { x: 8_000, y: 4_000, t: FLING.minSpanMs },
    ];
    const v = flingVelocity(track(points), FLING.minSpanMs);
    expect(Math.abs(v.vx)).toBe(MOTION_LIMITS.flingMax);
    expect(v.vy / v.vx).toBeCloseTo(0.5, 9);
  });

  it('a point stamped before the newest one (clock or event order) starts the track over', () => {
    const t = track([
      { x: 0, y: 0, t: 500 },
      { x: 10, y: 0, t: 510 },
      { x: 20, y: 0, t: 400 },
    ]);
    expect(t).toEqual([{ x: 20, y: 0, t: 400 }]);
  });
});
