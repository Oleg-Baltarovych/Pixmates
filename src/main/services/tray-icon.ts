// Tray icon source (MA-30, replaces the M0 placeholder blob): the character's head crop (shared/head-crop.ts) shown at
// 16 DIP. Pure: tray.ts does the image work.
import { HEAD_CROP_PX, headCrop, type AlphaImage, type IconRect } from '../../shared/head-crop.ts';
import { isBuiltinPackId } from '../../shared/pack.ts';

/** Icon size in DIP: the Windows small-icon size. */
export const TRAY_ICON_DIP = 16;
/** Smallest crop side in art px (32 px at scale factor 2 = 16 DIP). */
export const TRAY_ICON_PX = HEAD_CROP_PX;

export interface IconCrop {
  readonly rect: IconRect;
  /** `rect.width / TRAY_ICON_DIP`: the crop always shows at 16 DIP. */
  readonly scaleFactor: number;
}

/** The head crop of one frame with the scale factor that shows it at 16 DIP; undefined when there is no crop. */
export function trayIconCrop(frame: IconRect, image: AlphaImage): IconCrop | undefined {
  const rect = headCrop(frame, image);
  return rect && { rect, scaleFactor: rect.width / TRAY_ICON_DIP };
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * Why main must not build an icon from this pack's atlas, or undefined when it may: built-ins only until pack
 * import exists, and the decoded image must match the PNG header size the registry validated.
 */
export function trayIconProblem(
  pack: { readonly id: string; readonly atlasSize: Size },
  decoded: Size,
): string | undefined {
  if (!isBuiltinPackId(pack.id)) return `${pack.id} is not a built-in pack`;
  const { width, height } = pack.atlasSize;
  if (decoded.width !== width || decoded.height !== height) {
    return `decoded atlas ${String(decoded.width)}×${String(decoded.height)} ≠ header ${String(width)}×${String(height)}`;
  }
  return undefined;
}
