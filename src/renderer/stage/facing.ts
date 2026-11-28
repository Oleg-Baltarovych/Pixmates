// Runtime mirroring (ADR 010): sided animations are authored facing right; left is a horizontal mirror. Pure helpers.
import type { Facing } from '../../shared/pack.ts';

/** Does an animation authored as `authored` (absent = front) need a mirror to face `wanted`? Front never mirrors. */
export function needsMirror(authored: Facing | undefined, wanted: Facing | undefined): boolean {
  if (authored === undefined || authored === 'front' || wanted === undefined || wanted === 'front') return false;
  return authored !== wanted;
}

/**
 * Art px to move a frame mirrored about its centre so it flips around the pivot column `anchorX · frameW` instead
 * (0 for the built-ins' foot pivot x 0.5).
 */
export const mirrorShiftPx = (anchorX: number, frameW: number): number => (2 * anchorX - 1) * frameW;

/**
 * Column of a frame-px FX anchor (`fx[i].x`, authored facing) once the frame is drawn mirrored: the stage flips the
 * texture inside its frame rectangle (`groupD8.MIRROR_HORIZONTAL`), so pixel column x shows at column `w − 1 − x`
 * (its centre x + 0.5 lands at w − (x + 0.5)), measured from the mirrored frame's own top-left, which `play` has
 * already moved by `mirrorShiftPx`. Same convention as the hit-test. y never changes.
 */
export const mirrorFxX = (x: number, frameW: number): number => frameW - 1 - x;
