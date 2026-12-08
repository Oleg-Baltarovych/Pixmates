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
 * The notice bubble (M4-17, ADR 017 §1 reuse): the same window, shown without focus at this height (the notice card
 * only, so the transparent rest of a full bubble never covers the desktop), and how many notices an open bubble keeps
 * in its log.
 */
export const CHAT_NOTICE = {
  heightDip: 200,
  logMax: 20,
} as const;
