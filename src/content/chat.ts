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
