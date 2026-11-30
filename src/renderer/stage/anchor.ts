// Where the frame goes for a foot point (M1-27, ADR 009/012): the frame-state gives the pivot in overlay DIP; the
// animation's anchor (else the pack's) sits on it, a mirrored frame flips about the pivot column (ADR 010), and the
// top-left lands on a whole device pixel so nearest filtering stays crisp at 125 % / 150 % (rules/render.md). Pure.
import type { PayloadOf } from '../../shared/ipc.ts';
import { OPAQUE_ALPHA, type AlphaMask } from './hit-test.ts';

/** A DIP coordinate rounded to a whole device pixel. */
export const snapDip = (dip: number, dpr: number): number => Math.round(dip * dpr) / dpr;

export interface Placement {
  /** Foot pivot, overlay DIP. */
  readonly pivotX: number;
  readonly pivotY: number;
  /** Anchor inside the frame, 0…1 of its size, in the authored facing. */
  readonly anchorX: number;
  readonly anchorY: number;
  /** Frame size, art px. */
  readonly frameW: number;
  readonly frameH: number;
  /** DIP per art px (integer scale / device pixel ratio). */
  readonly pixelDip: number;
  /** Drawn flipped inside its frame (`groupD8.MIRROR_HORIZONTAL`): the pivot column is then (1 − anchorX)·w. */
  readonly mirrored: boolean;
  readonly dpr: number;
}

/**
 * Art rows of the frame above the surface for an anchor `y` (0…1 of `frameH`): always a whole row, so the edge never
 * splits an art row (M1-27 review). The rig writes joints at pixel centres (k + ½, e.g. the sit_edge seat) and the
 * manifest rounds anchors to 4 decimals, so the value is first taken to the nearest half row; a centre then puts the
 * surface on the top of its row k (the skirt above, the legs fully below), a boundary (feet, y = 1) stays put.
 */
export const rowsAbove = (anchorY: number, frameH: number): number => Math.floor(Math.round(anchorY * frameH * 2) / 2);

/** Top-left (overlay DIP, device-pixel snapped) of the frame whose anchor sits on the pivot. */
export function spriteTopLeft(p: Placement): { readonly x: number; readonly y: number } {
  const ax = p.mirrored ? 1 - p.anchorX : p.anchorX;
  return {
    x: snapDip(p.pivotX - ax * p.frameW * p.pixelDip, p.dpr),
    y: snapDip(p.pivotY - rowsAbove(p.anchorY, p.frameH) * p.pixelDip, p.dpr),
  };
}

/**
 * The deepest row (frame px, 0 = top) holding an opaque px in any frame of `anim`, so a pose resting on it never dips
 * below the surface on a lower frame (D-32); undefined when every frame is empty. Same threshold as the hit-test.
 */
export function lowestOpaqueRow(
  mask: AlphaMask,
  anim: { readonly frames: number; readonly origin: { readonly x: number; readonly y: number } },
  frameSize: { readonly w: number; readonly h: number },
): number | undefined {
  for (let y = frameSize.h - 1; y >= 0; y--) {
    const ay = anim.origin.y + y;
    if (ay < 0 || ay >= mask.height) continue;
    for (let x = 0; x < anim.frames * frameSize.w; x++) {
      const ax = anim.origin.x + x;
      if (ax >= 0 && ax < mask.width && (mask.alpha[ay * mask.width + ax] ?? 0) >= OPAQUE_ALPHA) return y;
    }
  }
  return undefined;
}

/**
 * The anchor y (0…1 of `frameH`) to place by for main's `rest` (D-32): the authored one, or just below the lowest opaque
 * row, so that row's bottom is the surface (`rowsAbove` = row + 1). An empty anim keeps the authored one.
 */
export const restAnchorY = (
  rest: PayloadOf<'stage:frame-state'>['rest'],
  anchorY: number,
  lowestRow: number | undefined,
  frameH: number,
): number => (rest === 'lowest-row' && lowestRow !== undefined ? (lowestRow + 1) / frameH : anchorY);
