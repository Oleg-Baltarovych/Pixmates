// Desktop sensing numbers (SPEC §4.2, ADR 014, plan M1 Content). Data only; `main/sensors/desktop.ts` reads them.
import type { SensingRate } from '../core/types.ts';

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

/**
 * How far past the work area a clipped window rect may reach, DIP. A window extending beyond the overlay is cut to the
 * work area plus this margin: a top cut to −1 is above the overlay, so it is never a surface (`visibleTops` keeps
 * edges inside the work area only), while the part over the overlay still hides what it covers. Keeps every
 * coordinate inside `INPUT_LIMITS.coordDip`, which the core checks.
 */
export const CLIP_MARGIN_DIP = 1;

/**
 * Largest |coordinate| a physical-px window bound may have and still be converted, px. Real virtual screens are far
 * inside it (16 K displays side by side are ≈ 2^16); anything beyond is a corrupt answer from the binding and is
 * dropped before `screenToDipRect` sees it.
 */
export const PX_COORD_MAX = 2 ** 20;
