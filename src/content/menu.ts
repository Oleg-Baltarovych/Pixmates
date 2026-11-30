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

/**
 * Radial arc (UI-GUIDE §3, plan M1-31): items sit `MENU_WINDOW.radiusDip` from the anchor, `stepDeg` apart, the fan
 * centred as close to straight up (`preferDeg`, screen angles: 0 = right, −90 = up) as the window allows. Angles are
 * tried every `sampleDeg`. When the free arc is shorter than the fan, the step shrinks to fit; if neighbours would then
 * overlap (an anchor near a window corner leaves about a quarter turn), the radius grows by `radiusStepDip` up to
 * `maxRadiusDip` until they do not (a longer arc in the same quarter).
 */
export const MENU_ARC = {
  stepDeg: 45,
  preferDeg: -90,
  sampleDeg: 1,
  radiusStepDip: 5,
  maxRadiusDip: 400,
} as const;

/**
 * The room one item needs around its centre (DIP) so it stays inside the window and clear of its neighbours: the
 * 54-DIP icon box and its label below (one line of Tiny5 16 in a 2-px box; the widest, «Налаштування», ≈ 120 DIP). A
 * disabled item's reason shows only while it is hovered or focused, above its neighbours, so it takes no room here.
 */
export const MENU_ITEM_EXTENT = {
  halfWidthDip: 62,
  upDip: 30,
  downDip: 60,
} as const;

/**
 * The character gallery sub-panel (UI-GUIDE §3: floating box of cells): `columns` cells per row, fixed cell size so the
 * panel size is known before layout, `gapDip` from the anchor, `edgeDip` from the window edges (pixel box + drop).
 */
export const MENU_GALLERY = {
  columns: 4,
  cellWidthDip: 88,
  cellHeightDip: 100,
  cellGapDip: 6,
  padDip: 10,
  noteDip: 24,
  gapDip: 24,
  edgeDip: 12,
} as const;
