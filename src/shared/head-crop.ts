// The character's head as a square crop of its first idle frame (MA-30, moved from main/services/tray-icon.ts at
// MD-01): from the figure's top opaque row, so ears and hats stay in (owner review). Shared by the tray icon (main)
// and the app icon (`tools/build-icon.ts`). Pure: callers do the image work.
import { resolveAnim } from './anim.ts';

/** Smallest crop side in art px; wider headwear widens the square. */
export const HEAD_CROP_PX = 32;

export interface IconRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The manifest fields the crop needs (a validated `Manifest` fits). */
export interface IconFrames {
  readonly frameSize: { readonly w: number; readonly h: number };
  readonly animations: Readonly<
    Record<string, { readonly origin?: { readonly x: number; readonly y: number } | undefined }>
  >;
  readonly fallbacks: Readonly<Record<string, string>>;
}

/** 4 bytes per px with alpha at byte 3: RGBA and BGRA (`NativeImage.toBitmap`) alike. */
export interface AlphaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Atlas rectangle of frame 0 of the pack's idle animation; undefined when the pack has no idle. */
export function idleFrameRect(manifest: IconFrames): IconRect | undefined {
  const name = resolveAnim('idle_a', manifest);
  const anim = name === undefined ? undefined : manifest.animations[name];
  if (!anim) return undefined;
  const origin = anim.origin ?? { x: 0, y: 0 }; // SPEC §5.1: no origin = the strip starts at the atlas corner
  return { x: origin.x, y: origin.y, width: manifest.frameSize.w, height: manifest.frameSize.h };
}

/** Opaque-px bounds of `rows` (frame-relative) inside the frame, or undefined when none is opaque. */
function opaqueBounds(frame: IconRect, image: AlphaImage, fromRow: number, toRow: number) {
  let top = -1;
  let minX = frame.width;
  let maxX = -1;
  for (let y = fromRow; y < Math.min(toRow, frame.height); y++) {
    const row = (frame.y + y) * image.width + frame.x;
    for (let x = 0; x < frame.width; x++) {
      if ((image.data[(row + x) * 4 + 3] ?? 0) === 0) continue;
      if (top < 0) top = y;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
  }
  return top < 0 ? undefined : { top, minX, maxX };
}

const clamp = (value: number, max: number): number => Math.min(Math.max(value, 0), max);

/**
 * Square head crop of one frame (atlas coordinates): top = the figure's top opaque row, side = HEAD_CROP_PX or the
 * width of the figure's top HEAD_CROP_PX rows when wider (capped by the frame), centred on those rows and kept inside
 * the frame. Undefined for an empty frame or one outside the image.
 */
export function headCrop(frame: IconRect, image: AlphaImage): IconRect | undefined {
  const inside = frame.x + frame.width <= image.width && frame.y + frame.height <= image.height;
  if (!inside || image.data.length < image.width * image.height * 4) return undefined;
  const figure = opaqueBounds(frame, image, 0, frame.height);
  if (!figure) return undefined;
  const head = opaqueBounds(frame, image, figure.top, figure.top + HEAD_CROP_PX) ?? figure;
  const side = Math.min(Math.max(HEAD_CROP_PX, head.maxX - head.minX + 1), frame.width, frame.height);
  const x = clamp(Math.round((head.minX + head.maxX + 1 - side) / 2), frame.width - side);
  const y = clamp(figure.top, frame.height - side);
  return { x: frame.x + x, y: frame.y + y, width: side, height: side };
}
