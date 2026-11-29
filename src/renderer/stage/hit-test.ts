// Alpha hit-test for click-through (SPEC §3.1, rules/render.md). Pure: unit-tested without Pixi.

/** One alpha byte per art pixel, row-major (the atlas alpha the stage reads once per pack). */
export interface AlphaMask {
  readonly width: number;
  readonly height: number;
  readonly alpha: Uint8Array;
}

/** Alpha below this counts as transparent (anti-click on faint pixels; built-in art is binary 0 / 255). */
export const OPAQUE_ALPHA = 128;

/** The current frame's rectangle inside the mask (an atlas), in art pixels. */
export interface FrameRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** Drawn mirrored (left-facing travel): screen column x shows art column w − 1 − x. */
  readonly mirrored?: boolean;
}

/**
 * Is the point (DIP, stage coordinates) over an opaque art pixel of a sprite whose top-left is at (spriteX, spriteY)
 * DIP, whose art pixels are `pixelDip` DIP wide, and which shows frame `rect` of an atlas mask (one atlas per
 * character)? Pixels outside the frame never count, even if the atlas has art there.
 */
export function isOpaqueInFrame(
  mask: AlphaMask,
  rect: FrameRect,
  spriteX: number,
  spriteY: number,
  pixelDip: number,
  pointX: number,
  pointY: number,
): boolean {
  if (!(pixelDip > 0)) return false;
  const fx = Math.floor((pointX - spriteX) / pixelDip);
  const fy = Math.floor((pointY - spriteY) / pixelDip);
  if (fx < 0 || fy < 0 || fx >= rect.w || fy >= rect.h) return false;
  const ax = rect.x + (rect.mirrored === true ? rect.w - 1 - fx : fx);
  const ay = rect.y + fy;
  if (ax < 0 || ay < 0 || ax >= mask.width || ay >= mask.height) return false;
  return (mask.alpha[ay * mask.width + ax] ?? 0) >= OPAQUE_ALPHA;
}

/** One drawn sprite for the hit-test: its atlas mask, the frame it shows and where (DIP). */
export interface HitTarget {
  readonly mask: AlphaMask;
  readonly rect: FrameRect;
  readonly x: number;
  readonly y: number;
  readonly pixelDip: number;
  readonly visible: boolean;
}

/** The topmost (last drawn) visible target with an opaque pixel at the point, if any. */
export function topHit<T extends HitTarget>(targets: readonly T[], pointX: number, pointY: number): T | undefined {
  for (let i = targets.length - 1; i >= 0; i--) {
    const t = targets[i];
    if (t?.visible === true && isOpaqueInFrame(t.mask, t.rect, t.x, t.y, t.pixelDip, pointX, pointY)) return t;
  }
  return undefined;
}

/**
 * The click-through report due for the last known cursor (undefined = outside the stage) over the targets as drawn
 * now: the new "over an opaque pixel" value when it differs from `previous`, else null (report only changes). Run on
 * every mouse move and after every pose or pivot change, so a sprite that moves under a still cursor (or away from
 * it) toggles click-through without waiting for the mouse.
 */
export function hitChange(
  previous: boolean,
  cursor: { readonly x: number; readonly y: number } | undefined,
  targets: readonly HitTarget[],
): boolean | null {
  const over = cursor !== undefined && topHit(targets, cursor.x, cursor.y) !== undefined;
  return over === previous ? null : over;
}

/**
 * Is the point (DIP) within `marginArt` art px (× each target's DIP per art px) of a visible target's frame box,
 * transparent pixels included? The stage sends near-cursor `pointer` samples only then (M1-28, `NEAR_SAMPLES`), so the
 * core sees the approach to the character, not the whole desktop, and nothing while it is hidden.
 */
export function isNear(targets: readonly HitTarget[], pointX: number, pointY: number, marginArt: number): boolean {
  return targets.some((t) => {
    if (!t.visible) return false;
    const margin = marginArt * t.pixelDip;
    return (
      pointX >= t.x - margin &&
      pointX < t.x + t.rect.w * t.pixelDip + margin &&
      pointY >= t.y - margin &&
      pointY < t.y + t.rect.h * t.pixelDip + margin
    );
  });
}

/**
 * Whether the near zone was left without the mouse moving (M1-28 review): a `pointer` sample went out since the last
 * `pointer-leave` (`sent`) and the last known cursor (undefined = outside the stage) is no longer near a target as
 * drawn now (the character walked, flew or hid away). The stage then sends one `pointer-leave`, never a sample: a
 * sample stands for a mouse move.
 */
export const leftNear = (
  sent: boolean,
  cursor: { readonly x: number; readonly y: number } | undefined,
  targets: readonly HitTarget[],
  marginArt: number,
): boolean => sent && (cursor === undefined || !isNear(targets, cursor.x, cursor.y, marginArt));
