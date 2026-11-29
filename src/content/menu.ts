// Radial menu window numbers (ADR 015, UI-GUIDE §3, plan M1-25). Data only; `main/menu/*` reads them.

/**
 * The menu window: a square ≈ 2 × (item radius + item box + margin) DIP centred on the right-click point (on the
 * character), clamped to the work area. 175-px item radius and 54-px item boxes are UI-GUIDE §3; the margin leaves
 * room for the 2-px label box and the open animation's overshoot.
 */
export const MENU_WINDOW = {
  radiusDip: 175,
  itemDip: 54,
  marginDip: 16,
} as const;

/** The square's side in DIP (490). */
export const MENU_WINDOW_SIDE_DIP = 2 * (MENU_WINDOW.radiusDip + MENU_WINDOW.itemDip + MENU_WINDOW.marginDip);

/**
 * Re-open flood guard (M1-22 security review): after a menu window opened or closed, the next one may open only this
 * many ms later. Each open starts a renderer process; a deliberate right-click right after Esc is still > 250 ms.
 */
export const MENU_REOPEN_GAP_MS = 250;

/**
 * `menu:action` per menu window (a fresh budget for each window opened), like the stage's discrete input
 * (`STAGE_ACTIONS`): a few choices per second.
 */
export const MENU_ACTIONS = { hz: 5, burst: 5 } as const;
