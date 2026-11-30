// Radial menu window placement (plan M1-25, ADR 015): a square centred on the right-click point, clamped to the work
// area, with the point carried inside the window for the menu's arc layout.
import { describe, expect, it } from 'vitest';
import { MENU_WINDOW_SIDE_DIP } from '../../../src/content/menu.ts';
import { menuPlacement } from '../../../src/main/menu/placement.ts';

const side = MENU_WINDOW_SIDE_DIP;
const half = side / 2;
const workArea = { x: 0, y: 0, width: 1920, height: 1032 };

describe('menuPlacement', () => {
  it('centres the square on the point when it fits', () => {
    const placed = menuPlacement({ x: 900, y: 500 }, workArea);
    expect(placed.bounds).toEqual({ x: 900 - half, y: 500 - half, width: side, height: side });
    expect(placed.anchor).toEqual({ x: half, y: half });
  });

  it('clamps to the work area and moves the anchor with it (character on the taskbar edge)', () => {
    const placed = menuPlacement({ x: 30, y: 1000 }, workArea);
    expect(placed.bounds).toEqual({ x: 0, y: 1032 - side, width: side, height: side });
    expect(placed.anchor).toEqual({ x: 30, y: 1000 - (1032 - side) });
  });

  it('places in screen DIP for a work area that does not start at the origin; the point stays overlay DIP', () => {
    const area = { x: 1920, y: 48, width: 1920, height: 1032 };
    const placed = menuPlacement({ x: 1800, y: 10 }, area);
    expect(placed.bounds).toEqual({ x: 1920 + 1920 - side, y: 48, width: side, height: side });
    expect(placed.anchor).toEqual({ x: 1800 - (1920 - side), y: 10 });
  });

  it('shrinks to a work area smaller than the square, never past its edges', () => {
    const placed = menuPlacement({ x: 100, y: 100 }, { x: 0, y: 0, width: 300, height: 200 });
    expect(placed.bounds).toEqual({ x: 0, y: 0, width: 300, height: 200 });
    expect(placed.anchor).toEqual({ x: 100, y: 100 });
  });

  it('rounds to whole DIP and keeps the anchor inside the window for a point off the work area', () => {
    const placed = menuPlacement({ x: 2500.6, y: -40.2 }, workArea);
    expect(placed.bounds).toEqual({ x: 1920 - side, y: 0, width: side, height: side });
    expect(placed.anchor).toEqual({ x: side, y: 0 });
    const { bounds, anchor } = placed;
    for (const v of [bounds.x, bounds.y, bounds.width, bounds.height, anchor.x, anchor.y]) {
      expect(Number.isInteger(v)).toBe(true);
    }
  });
});
