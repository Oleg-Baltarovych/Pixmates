// Where the radial menu window goes (plan M1-25, ADR 015): a square of `MENU_WINDOW_SIDE_DIP` centred on the
// right-click point (the cursor is over the character's opaque pixels, or no menu opens), clamped to the work area.
// The point is carried inside the window (`menu:state.anchor`), since a clamped window is no longer centred on it.
import { MENU_WINDOW_SIDE_DIP } from '../../content/menu.ts';

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MenuPlacement {
  /** Window bounds in screen DIP (whole numbers). */
  readonly bounds: Rect;
  /** The point inside the window, DIP from its top-left, within [0, width] × [0, height]. */
  readonly anchor: { readonly x: number; readonly y: number };
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);

/** `point` in overlay DIP (origin = work-area top-left, as the core's `OpenMenu`); `workArea` in screen DIP. */
export function menuPlacement(point: { readonly x: number; readonly y: number }, workArea: Rect): MenuPlacement {
  const width = Math.min(MENU_WINDOW_SIDE_DIP, Math.floor(workArea.width));
  const height = Math.min(MENU_WINDOW_SIDE_DIP, Math.floor(workArea.height));
  const px = Math.round(point.x);
  const py = Math.round(point.y);
  // Offsets inside the work area, so the window never leaves it.
  const left = clamp(px - Math.round(width / 2), 0, Math.floor(workArea.width) - width);
  const top = clamp(py - Math.round(height / 2), 0, Math.floor(workArea.height) - height);
  return {
    bounds: { x: Math.round(workArea.x) + left, y: Math.round(workArea.y) + top, width, height },
    anchor: { x: clamp(px - left, 0, width), y: clamp(py - top, 0, height) },
  };
}
