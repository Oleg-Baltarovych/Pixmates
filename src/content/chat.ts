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
 * is line-clamped, the notice never scrolls). It opens at its cap until the page's first measure (the bubble is drawn
 * at the window's bottom, so the transparent rest covers nothing), and an open bubble keeps `logMax` notices in its log.
 * The first-run welcome (MD-07) is never clamped: its cap `welcomeMaxDip` holds the tallest welcome card (the longest
 * `line.<id>.welcome` of the 8 characters' uk lines, measured at 100 % and 125 % in the chat captures; MD-08 review
 * re-measure: every line wraps to 2 rows and the tray hint to 2, card 282 DIP, 302 for one transient reflow), plus one
 * 15 px × 1.45 text row of headroom, rounded up.
 */
export const CHAT_NOTICE = {
  minDip: 96,
  maxDip: 240,
  welcomeMaxDip: 304,
  logMax: 20,
} as const;
