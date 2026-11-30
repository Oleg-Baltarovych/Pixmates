// Window-edge surface rules (SPEC §4.2, plan M1-06). Data only; `core/surfaces.ts` reads them.

/**
 * Narrowest window top edge the character may use, in art px (× the sprite's DIP per art px, so it scales with the
 * size preset). 32 = two thirds of the 48-px frame width: room to stand with a stride to spare; a thinner sliver
 * between two overlapping windows reads as a glitch, not a ledge.
 */
export const SURFACE_MIN_WIDTH_ART = 32;

/**
 * How far a window top may shift vertically, in DIP, and still be the edge a character stands on. 1 DIP absorbs
 * physical-px → DIP rounding of DWM bounds (1 px ≤ 1 DIP at ≥ 100 %); any larger shift is a real move → fall.
 */
export const SURFACE_MOVED_TOLERANCE_DIP = 1;
