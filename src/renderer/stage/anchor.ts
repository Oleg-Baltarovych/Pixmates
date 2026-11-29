// Where the frame goes for a foot point (M1-27, ADR 009/012): the frame-state gives the pivot in overlay DIP; the
// animation's anchor (else the pack's) sits on it, a mirrored frame flips about the pivot column (ADR 010), and the
// top-left lands on a whole device pixel so nearest filtering stays crisp at 125 % / 150 % (rules/render.md). Pure.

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
