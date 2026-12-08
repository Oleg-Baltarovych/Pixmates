// Where the chat bubble window goes (ADR 017 §1, plan M2-18): beside the character's shown frame, on the side with room
// for the whole bubble (right first; with room on neither, the larger side), its bottom level with the frame's bottom
// (the feet), clamped to the work area. `side` is where the bubble is: the body faces it and the tail points back.
import { CHAT_BUBBLE } from '../../content/chat.ts';
import type { ChatSide } from '../../core/types.ts';
import type { Rect } from '../menu/placement.ts';

export interface BubblePlacement {
  /** Window bounds in screen DIP (whole numbers). */
  readonly bounds: Rect;
  readonly side: ChatSide;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);

/** `frame` and `workArea` in screen DIP; `heightDip` = the window's height (the notice bubble is shorter, M4-17). */
export function bubblePlacement(
  frame: Rect,
  workArea: Rect,
  heightDip: number = CHAT_BUBBLE.heightDip,
): BubblePlacement {
  const areaX = Math.round(workArea.x);
  const areaY = Math.round(workArea.y);
  const areaW = Math.floor(workArea.width);
  const areaH = Math.floor(workArea.height);
  const width = Math.min(CHAT_BUBBLE.widthDip, areaW);
  const height = Math.min(heightDip, areaH);
  const frameLeft = Math.round(frame.x);
  const frameRight = Math.round(frame.x + frame.width);
  const frameBottom = Math.round(frame.y + frame.height);
  const roomRight = areaX + areaW - (frameRight + CHAT_BUBBLE.gapDip);
  const roomLeft = frameLeft - CHAT_BUBBLE.gapDip - areaX;
  const side: ChatSide =
    roomRight >= width ? 'right' : roomLeft >= width ? 'left' : roomRight >= roomLeft ? 'right' : 'left';
  const x = side === 'right' ? frameRight + CHAT_BUBBLE.gapDip : frameLeft - CHAT_BUBBLE.gapDip - width;
  return {
    side,
    bounds: {
      x: clamp(x, areaX, areaX + areaW - width),
      y: clamp(frameBottom - height, areaY, areaY + areaH - height),
      width,
      height,
    },
  };
}
