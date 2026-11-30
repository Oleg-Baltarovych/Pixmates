// Radial menu layout (ADR 015, UI-GUIDE §3, plan M1-31): items on a 175-DIP arc around `menu:state.anchor`, the fan as
// close to straight up as the window (= the work area where it was clamped) allows, the radius growing only where a
// corner leaves too short an arc; the gallery panel beside the anchor.
import { describe, expect, it } from 'vitest';
import {
  MENU_ARC,
  MENU_GALLERY,
  MENU_ITEM_EXTENT,
  MENU_WINDOW,
  MENU_WINDOW_SIDE_DIP,
} from '../../../src/content/menu.ts';
import { galleryPanel, radialLayout, type ArcItem } from '../../../src/shared/radial-layout.ts';

const side = MENU_WINDOW_SIDE_DIP;
const view = { width: side, height: side };
const R: number = MENU_WINDOW.radiusDip;
const E = MENU_ITEM_EXTENT;

const inside = (item: ArcItem, v = view): boolean =>
  item.x - E.halfWidthDip >= 0 &&
  item.x + E.halfWidthDip <= v.width &&
  item.y - E.upDip >= 0 &&
  item.y + E.downDip <= v.height;

/** No two item boxes (icon + label) overlap. */
const apart = (items: readonly ArcItem[]): boolean =>
  items.every((a, i) =>
    items
      .slice(i + 1)
      .every((b) => Math.abs(a.x - b.x) >= 2 * E.halfWidthDip || Math.abs(a.y - b.y) >= E.upDip + E.downDip),
  );

const onRing = (item: ArcItem, anchor: { x: number; y: number }, radius = R): boolean =>
  Math.abs(Math.hypot(item.x - anchor.x, item.y - anchor.y) - radius) <= 1;

describe('radialLayout', () => {
  it('fans the items straight up, stepDeg apart, on the 175-DIP ring, when the anchor is centred', () => {
    const anchor = { x: side / 2, y: side / 2 };
    const { radius, items } = radialLayout(anchor, view, 4);
    expect(radius).toBe(R);
    const half = (3 * MENU_ARC.stepDeg) / 2;
    expect(items.map((item) => item.angleDeg)).toEqual([-90 - half, -90 - half / 3, -90 + half / 3, -90 + half]);
    for (const item of items) {
      expect(onRing(item, anchor)).toBe(true);
      expect(inside(item)).toBe(true);
    }
    expect(apart(items)).toBe(true);
    // Left to right over the top: the first item is the leftmost.
    expect(items.map((item) => item.x)).toEqual([...items.map((item) => item.x)].sort((a, b) => a - b));
  });

  it('keeps the ring and every item inside the window when the character stands on the taskbar', () => {
    const anchor = { x: side / 2, y: side - 45 };
    const { radius, items } = radialLayout(anchor, view, 4);
    expect(radius).toBe(R);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(inside(item)).toBe(true);
      expect(onRing(item, anchor)).toBe(true);
      expect(item.y).toBeLessThan(anchor.y);
    }
    expect(apart(items)).toBe(true);
  });

  it('in a corner, turns the fan into the free quarter and grows the radius until the items stand apart', () => {
    const anchor = { x: 40, y: side - 45 };
    const { radius, items } = radialLayout(anchor, view, 4);
    expect(items).toHaveLength(4);
    expect(radius).toBeGreaterThan(R);
    expect(radius).toBeLessThanOrEqual(MENU_ARC.maxRadiusDip);
    for (const item of items) {
      expect(inside(item)).toBe(true);
      expect(onRing(item, anchor, radius)).toBe(true);
      expect(item.x).toBeGreaterThan(anchor.x);
      expect(item.y).toBeLessThan(anchor.y);
    }
    expect(apart(items)).toBe(true);
  });

  it('opens downward when the anchor is at the top of the window', () => {
    const anchor = { x: side / 2, y: 20 };
    const { items } = radialLayout(anchor, view, 4);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(inside(item)).toBe(true);
      expect(item.y).toBeGreaterThan(anchor.y);
    }
  });

  it('keeps every item inside the window and apart from the others for any anchor in it', () => {
    for (let x = 0; x <= side; x += 35) {
      for (let y = 0; y <= side; y += 35) {
        const { items } = radialLayout({ x, y }, view, 4);
        expect(items).toHaveLength(4);
        for (const item of items) {
          expect(inside(item), `anchor ${String(x)},${String(y)}`).toBe(true);
          expect(Number.isInteger(item.x) && Number.isInteger(item.y)).toBe(true);
        }
        expect(apart(items), `anchor ${String(x)},${String(y)}`).toBe(true);
      }
    }
  });

  it('lays out nothing for no items and one item straight up', () => {
    const anchor = { x: side / 2, y: side / 2 };
    expect(radialLayout(anchor, view, 0).items).toEqual([]);
    expect(radialLayout(anchor, view, 1).items).toEqual([{ x: side / 2, y: side / 2 - R, angleDeg: -90 }]);
  });
});

describe('galleryPanel', () => {
  const G = MENU_GALLERY;
  const width4 = 4 * G.cellWidthDip + 3 * G.cellGapDip + 2 * G.padDip;
  const height2 = 2 * G.cellHeightDip + G.cellGapDip + 2 * G.padDip + G.noteDip;

  it('sizes rows of `columns` cells and sits above the anchor when there is room', () => {
    const anchor = { x: side / 2, y: side - 45 };
    const panel = galleryPanel(anchor, view, 8);
    expect(panel).toMatchObject({ columns: 4, width: width4, height: height2 });
    expect(panel.x).toBe(Math.round(side / 2 - width4 / 2));
    expect(panel.y + panel.height).toBe(anchor.y - G.gapDip);
  });

  it('goes below the anchor when it cannot fit above, and stays inside the edges', () => {
    const panel = galleryPanel({ x: 20, y: 30 }, view, 8);
    expect(panel.y).toBe(30 + G.gapDip);
    expect(panel.x).toBe(G.edgeDip);
  });

  it('narrows to the cell count when there are fewer cells than columns', () => {
    const panel = galleryPanel({ x: side / 2, y: side / 2 }, view, 1);
    expect(panel.columns).toBe(1);
    expect(panel.width).toBe(G.cellWidthDip + 2 * G.padDip);
  });
});
