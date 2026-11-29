// Runtime mirroring (ADR 010): sided animations are authored facing right; left is a horizontal mirror. Pure helpers.
import type { Facing } from '../../shared/pack.ts';

/** Does an animation authored as `authored` (absent = front) need a mirror to face `wanted`? Front never mirrors. */
export function needsMirror(authored: Facing | undefined, wanted: Facing | undefined): boolean {
  if (authored === undefined || authored === 'front' || wanted === undefined || wanted === 'front') return false;
  return authored !== wanted;
}

/**
 * Column of a frame-px FX anchor (`fx[i].x`, authored facing) once the frame is drawn mirrored: the stage flips the
 * texture inside its frame rectangle (`groupD8.MIRROR_HORIZONTAL`), so pixel column x shows at column `w − 1 − x`
 * (its centre x + 0.5 lands at w − (x + 0.5)), measured from the mirrored frame's own top-left, which `spriteTopLeft`
 * (`anchor.ts`) places about the foot pivot. Same convention as the hit-test. y never changes.
 */
export const mirrorFxX = (x: number, frameW: number): number => frameW - 1 - x;
