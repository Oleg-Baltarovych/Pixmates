// Radial menu layout (ADR 015, UI-GUIDE §3, plan M1-31), pure so it is tested without a DOM. The menu window is a square
// centred on the right-click point unless the work area clamped it, so its edges are the work-area edges where the
// anchor sits near them: the items go on the part of the ring around the anchor where they fit inside the window.
// Angles are screen angles in degrees: 0 = right, −90 = up (y grows down).
import { MENU_ARC, MENU_GALLERY, MENU_ITEM_EXTENT, MENU_WINDOW } from '../content/menu.ts';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** One item's centre (whole DIP from the window's top-left) and its angle around the anchor. */
export interface ArcItem extends Point {
  readonly angleDeg: number;
}

/** The gallery sub-panel's box (whole DIP) and its column count. */
export interface GalleryPanel extends Point, Size {
  readonly columns: number;
}

const RAD_PER_DEG = Math.PI / 180;
const FULL_TURN = 360;
const HALF_TURN = 180;

/** Clamp that prefers `lo` when the range is empty (a window smaller than the box). */
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(v, hi));

/** `deg` in (−180, 180]. */
const normalise = (deg: number): number => {
  const d = ((((deg + HALF_TURN) % FULL_TURN) + FULL_TURN) % FULL_TURN) - HALF_TURN;
  return d === -HALF_TURN ? HALF_TURN : d;
};

const pointAt = (anchor: Point, radius: number, deg: number): Point => ({
  x: anchor.x + radius * Math.cos(deg * RAD_PER_DEG),
  y: anchor.y + radius * Math.sin(deg * RAD_PER_DEG),
});

/** Whether an item centred at `p` (icon box and label) lies inside the window. */
const fits = (p: Point, view: Size): boolean =>
  p.x - MENU_ITEM_EXTENT.halfWidthDip >= 0 &&
  p.x + MENU_ITEM_EXTENT.halfWidthDip <= view.width &&
  p.y - MENU_ITEM_EXTENT.upDip >= 0 &&
  p.y + MENU_ITEM_EXTENT.downDip <= view.height;

/** Whether no two item boxes overlap (they are apart on one axis at least). */
const apart = (items: readonly Point[]): boolean =>
  items.every((a, i) =>
    items
      .slice(i + 1)
      .every(
        (b) =>
          Math.abs(a.x - b.x) >= 2 * MENU_ITEM_EXTENT.halfWidthDip ||
          Math.abs(a.y - b.y) >= MENU_ITEM_EXTENT.upDip + MENU_ITEM_EXTENT.downDip,
      ),
  );

/** A run of fitting sample angles, unwrapped so `from ≤ to` (`to` may pass 180). */
interface Run {
  readonly from: number;
  readonly to: number;
}

/** The contiguous arcs of the ring where an item fits; one run of a full turn when it fits everywhere. */
function freeRuns(anchor: Point, radius: number, view: Size): Run[] {
  const step = MENU_ARC.sampleDeg;
  const samples = Math.round(FULL_TURN / step);
  const ok = Array.from({ length: samples }, (_, k) => fits(pointAt(anchor, radius, -HALF_TURN + k * step), view));
  const start = ok.indexOf(false);
  if (start < 0) return [{ from: -HALF_TURN, to: HALF_TURN }];
  const runs: Run[] = [];
  let open: number | undefined;
  // Walk one turn from a non-fitting sample, so a run across ±180 is one run.
  for (let i = 1; i <= samples; i++) {
    const k = start + i;
    if (ok[k % samples] === true) {
      open ??= k;
    } else if (open !== undefined) {
      runs.push({
        from: -HALF_TURN + open * step,
        to: -HALF_TURN + (k - 1) * step,
      });
      open = undefined;
    }
  }
  return runs;
}

/** `deg` moved by whole turns to the one nearest `near`. */
const nearestTurn = (deg: number, near: number): number => deg + FULL_TURN * Math.round((near - deg) / FULL_TURN);

/** The run holding the preferred angle, else the longest (ties: the one whose middle is nearest it). */
function pickRun(runs: readonly Run[]): Run | undefined {
  const prefer = MENU_ARC.preferDeg;
  const holds = runs.find((r) => {
    const p = nearestTurn(prefer, (r.from + r.to) / 2);
    return p >= r.from && p <= r.to;
  });
  if (holds) return holds;
  const distance = (r: Run): number => Math.abs(normalise((r.from + r.to) / 2 - prefer));
  return [...runs].sort((a, b) => b.to - b.from - (a.to - a.from) || distance(a) - distance(b))[0];
}

/** The items and the ring radius they sit on. */
export interface ArcLayout {
  readonly radius: number;
  readonly items: readonly ArcItem[];
}

/** The fan on one radius: `stepDeg` apart near the preferred angle, or squeezed into a shorter free run. */
function fanOn(anchor: Point, view: Size, count: number, radius: number): ArcItem[] {
  const run = pickRun(freeRuns(anchor, radius, view));
  const gaps = count - 1;
  let centre: number = MENU_ARC.preferDeg;
  let step: number = MENU_ARC.stepDeg;
  if (run) {
    const length = run.to - run.from;
    const prefer = nearestTurn(MENU_ARC.preferDeg, (run.from + run.to) / 2);
    if (length >= gaps * MENU_ARC.stepDeg) {
      const half = (gaps * MENU_ARC.stepDeg) / 2;
      centre = clamp(prefer, run.from + half, run.to - half);
    } else {
      step = length / gaps;
      centre = (run.from + run.to) / 2;
    }
  }
  const first = centre - (gaps * step) / 2;
  return Array.from({ length: count }, (_, i) => {
    const angleDeg = normalise(first + i * step);
    const p = pointAt(anchor, radius, angleDeg);
    // Whole DIP, kept inside (a run's edge sample rounds by at most half a DIP; no run at all = pushed in).
    return {
      x: clamp(Math.round(p.x), MENU_ITEM_EXTENT.halfWidthDip, Math.floor(view.width - MENU_ITEM_EXTENT.halfWidthDip)),
      y: clamp(Math.round(p.y), MENU_ITEM_EXTENT.upDip, Math.floor(view.height - MENU_ITEM_EXTENT.downDip)),
      angleDeg,
    };
  });
}

/**
 * `count` item centres on a ring around `anchor`, left to right over the preferred side (the first item has the
 * smallest angle of the fan), inside the window. The ring is `MENU_WINDOW.radiusDip` unless the free arc there is too
 * short for the items to stand apart (an anchor near a window corner): then the smallest larger radius, in
 * `radiusStepDip` steps up to `maxRadiusDip`, where they do. If none does, the base ring with the squeezed fan.
 */
export function radialLayout(anchor: Point, view: Size, count: number): ArcLayout {
  if (count <= 0) return { radius: MENU_WINDOW.radiusDip, items: [] };
  for (let radius: number = MENU_WINDOW.radiusDip; radius <= MENU_ARC.maxRadiusDip; radius += MENU_ARC.radiusStepDip) {
    const items = fanOn(anchor, view, count, radius);
    if (apart(items) && items.every((item) => fits(item, view))) return { radius, items };
  }
  return {
    radius: MENU_WINDOW.radiusDip,
    items: fanOn(anchor, view, count, MENU_WINDOW.radiusDip),
  };
}

/**
 * The gallery panel for `count` cells: rows of up to `columns` cells (fixed cell size) plus a note line, centred on the
 * anchor's x and kept `edgeDip` inside the window; above the anchor when it fits there, else below, else as far up as
 * the edges allow.
 */
export function galleryPanel(anchor: Point, view: Size, count: number): GalleryPanel {
  const G = MENU_GALLERY;
  const columns = clamp(count, 1, G.columns);
  const rows = Math.max(1, Math.ceil(count / columns));
  const width = columns * G.cellWidthDip + (columns - 1) * G.cellGapDip + 2 * G.padDip;
  const height = rows * G.cellHeightDip + (rows - 1) * G.cellGapDip + 2 * G.padDip + G.noteDip;
  const x = clamp(Math.round(anchor.x - width / 2), G.edgeDip, view.width - G.edgeDip - width);
  const above = Math.round(anchor.y - G.gapDip - height);
  const below = Math.round(anchor.y + G.gapDip);
  const y =
    above >= G.edgeDip
      ? above
      : below + height <= view.height - G.edgeDip
        ? below
        : clamp(above, G.edgeDip, view.height - G.edgeDip - height);
  return { x, y, width, height, columns };
}
