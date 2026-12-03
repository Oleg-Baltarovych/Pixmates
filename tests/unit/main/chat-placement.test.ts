// M2-18 (ADR 017 §1): the bubble goes beside the character's shown frame, on the side with room (right first), its
// bottom at the frame's bottom, clamped to the work area; `side` is where the bubble is (the body faces it).
import { describe, expect, it } from 'vitest';
import { CHAT_BUBBLE } from '../../../src/content/chat.ts';
import { bubblePlacement } from '../../../src/main/chat/placement.ts';

const WORK = { x: 0, y: 0, width: 1920, height: 1032 };
const W = CHAT_BUBBLE.widthDip;
const H = CHAT_BUBBLE.heightDip;
const GAP = CHAT_BUBBLE.gapDip;
const frame = (x: number, y = 900, width = 136, height = 132) => ({ x, y, width, height });

describe('bubblePlacement', () => {
  it('goes right of the frame when it fits, bottom aligned with the frame', () => {
    const f = frame(400);
    expect(bubblePlacement(f, WORK)).toEqual({
      side: 'right',
      bounds: { x: 400 + 136 + GAP, y: 900 + 132 - H, width: W, height: H },
    });
  });

  it('goes left when the right has no room', () => {
    const f = frame(1700);
    const { side, bounds } = bubblePlacement(f, WORK);
    expect(side).toBe('left');
    expect(bounds.x).toBe(1700 - GAP - W);
  });

  it('with room on neither side it takes the larger and stays inside the work area', () => {
    const narrow = { x: 0, y: 0, width: 800, height: 600 };
    const { side, bounds } = bubblePlacement(frame(250, 400), narrow);
    expect(side).toBe('right');
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(800);
  });

  it('is clamped vertically (a character high on a window edge or at the top)', () => {
    expect(bubblePlacement(frame(400, 10), WORK).bounds.y).toBe(0);
    expect(bubblePlacement(frame(400, 1000), WORK).bounds.y).toBe(WORK.height - H);
  });

  it('respects a work area that is not at the origin and is smaller than the bubble', () => {
    const area = { x: 1920, y: 40, width: 300, height: 400 };
    const { bounds } = bubblePlacement(frame(2000, 200), area);
    expect(bounds).toEqual({ x: 1920, y: 40, width: 300, height: 400 });
  });

  it('gives whole DIP', () => {
    const { bounds } = bubblePlacement({ x: 400.4, y: 899.6, width: 135.7, height: 132.2 }, WORK);
    for (const v of Object.values(bounds)) expect(Number.isInteger(v)).toBe(true);
  });
});
