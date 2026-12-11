// Chat bubble window numbers (ADR 017 §1, UI-GUIDE §3, plan M2-18). Data only; `main/chat/placement.ts` reads them.

/**
 * The bubble window (DIP): UI-GUIDE §3 draws it 440 wide with a stepped tail toward the character; the height holds the
 * header, a few messages, the chips and the composer. `gapDip` = room between the character's frame and the window
 * (the tail is drawn inside the window, on the character's side).
 */
export const CHAT_BUBBLE = {
  widthDip: 440,
  heightDip: 520,
  gapDip: 4,
} as const;

/**
 * The notice bubble (M4-17, ADR 017 §1 reuse): the same window, shown without focus and fitted to its card (M4-24: the
 * page measures it, `chat:notice-size`, and main clamps the height to `minDip`..`maxDip`; past the cap the card's text
 * is line-clamped, the notice never scrolls). It opens at `maxDip` until the page's first measure (the bubble is drawn
 * at the window's bottom, so the transparent rest covers nothing), and an open bubble keeps `logMax` notices in its log.
 */
export const CHAT_NOTICE = {
  minDip: 96,
  maxDip: 240,
  logMax: 20,
} as const;
