// Desktop numbers (SPEC §4.2, plan M1 Content). Data only; `main/sensors/desktop.ts` reads the sensing cadence.
import type { SensingRate } from '../core/types.ts';

/**
 * Narrowest window top edge the character may use, in art px (× the sprite's DIP per art px, so it scales with the
 * size preset). 32 = two thirds of the 48-px frame width: room to stand with a stride to spare; a thinner sliver
 * between two overlapping windows reads as a glitch, not a ledge.
 */
export const SURFACE_MIN_WIDTH_ART = 32;

/**
 * Frame width of every built-in pack, in art px (ADR 012: 48 × 56, manifests `frame.w`; axis at x = 24). Half of it
 * keeps the whole sprite on screen while walking the floor.
 */
export const SPRITE_FRAME_WIDTH_ART = 48;

/**
 * Frame height of every built-in pack, in art px (ADR 012: 48 × 56, manifests `frame.h`). The headroom an edge needs
 * is this whole 56-px frame height, FX rows above the head included, so a bubble or mark never clips at the top.
 */
export const SPRITE_FRAME_HEIGHT_ART = 56;

/**
 * How far a window top may shift vertically, in DIP, and still be the edge a character stands on. 1 DIP absorbs
 * physical-px → DIP rounding of DWM bounds (1 px ≤ 1 DIP at ≥ 100 %); any larger shift is a real move → fall.
 */
export const SURFACE_MOVED_TOLERANCE_DIP = 1;

/**
 * Desktop sensing cadence per `SetSensing.desktop` rate (SPEC §4.2, ADR 014 mode (a): WinEvent hook + a slow
 * refresh). `fast` = standing on a window or in flight, `slow` = on the floor; `off` = no hook, no timer.
 * - `coalesceMs`: the first relevant WinEvent schedules one re-list this long after it; later events in that window
 *   ride along. 100 ms keeps a fall within the 250 ms budget while a window is dragged; on the floor 1000 ms keeps
 *   re-lists ≤ 1 Hz (SPEC §4.2).
 * - `refreshMs`: safety re-list after the last one, for changes no event reports (z-order without a foreground
 *   change). 1 s while on a window (rules/main.md); 10 s on the floor, where the hook carries the changes.
 */
export const DESKTOP_SENSING = {
  fast: { coalesceMs: 100, refreshMs: 1_000 },
  slow: { coalesceMs: 1_000, refreshMs: 10_000 },
} as const satisfies Record<Exclude<SensingRate, 'off'>, { readonly coalesceMs: number; readonly refreshMs: number }>;
