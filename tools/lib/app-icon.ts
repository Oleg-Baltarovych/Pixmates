// The app icon (MD-01, owner Q6): the default character's head crop (src/shared/head-crop.ts, the tray icon's crop)
// at the Windows icon sizes, scaled as pixel art — nearest-neighbour only, never a blend — and packed as one ICO.
// `pnpm sprites` writes it after the packs (build-sprites.ts); `node tools/build-icon.ts` rewrites only the icon.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CHARACTER } from '../../src/content/stage.ts';
import { headCrop, idleFrameRect, type IconFrames } from '../../src/shared/head-crop.ts';
import { manifestSchema } from '../../src/shared/pack.ts';
import { encodeIco } from './ico.ts';
import { decodePng, type RgbaImage } from './png.ts';
import { ATLAS_FILE, ROOT, sha256 } from './sprites.ts';

/** Shell sizes: small icons (16, 24 at 150 %), taskbar / 32, Explorer 48 / 64, large and jumbo 256. */
export const APP_ICON_SIZES = [16, 24, 32, 48, 64, 256] as const;

/**
 * A square source at `side`: scaled up by the largest whole factor and centred on a transparent square, or scaled
 * down by picking the source px under each output px centre. Nearest-neighbour both ways: only source colours.
 */
export function pixelScale(src: RgbaImage, side: number): RgbaImage {
  if (src.width !== src.height) throw new RangeError('pixelScale needs a square source');
  const s = src.width;
  const data = new Uint8Array(side * side * 4);
  const k = Math.floor(side / s);
  const shown = k >= 1 ? s * k : side;
  const pad = Math.floor((side - shown) / 2);
  for (let y = 0; y < shown; y++) {
    const sy = k >= 1 ? Math.floor(y / k) : Math.floor(((y + 0.5) * s) / side);
    for (let x = 0; x < shown; x++) {
      const sx = k >= 1 ? Math.floor(x / k) : Math.floor(((x + 0.5) * s) / side);
      const from = (sy * s + sx) * 4;
      data.set(src.data.subarray(from, from + 4), ((y + pad) * side + x + pad) * 4);
    }
  }
  return { width: side, height: side, data };
}

function crop(image: RgbaImage, x: number, y: number, side: number): RgbaImage {
  const data = new Uint8Array(side * side * 4);
  for (let row = 0; row < side; row++) {
    const from = ((y + row) * image.width + x) * 4;
    data.set(image.data.subarray(from, from + side * 4), row * side * 4);
  }
  return { width: side, height: side, data };
}

/** One image per APP_ICON_SIZES entry from a pack's idle head; throws when the pack has no opaque idle frame. */
export function appIconImages(pack: { readonly manifest: IconFrames; readonly atlas: RgbaImage }): RgbaImage[] {
  const frame = idleFrameRect(pack.manifest);
  const rect = frame && headCrop(frame, pack.atlas);
  if (!rect) throw new Error('the pack has no idle head to crop for the app icon');
  const head = crop(pack.atlas, rect.x, rect.y, rect.width);
  return APP_ICON_SIZES.map((side) => pixelScale(head, side));
}

/** The ICO bytes of `appIconImages`. Same pack → same bytes. */
export const appIcon = (pack: { readonly manifest: IconFrames; readonly atlas: RgbaImage }): Buffer =>
  encodeIco(appIconImages(pack));

/** Where the generated icon goes (git-ignored; electron-builder `win.icon`). */
export const APP_ICON_FILE = join('build', 'icon.ico');

/**
 * Writes APP_ICON_FILE from the default pack as `pnpm sprites` wrote it to resources/characters/ and returns a
 * `pnpm sprites`-style log line (path, hash, size).
 */
export function writeAppIcon(): string {
  const dir = join(ROOT, 'resources', 'characters', DEFAULT_CHARACTER);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  const bytes = appIcon({ manifest, atlas: decodePng(readFileSync(join(dir, ATLAS_FILE))) });
  const out = join(ROOT, APP_ICON_FILE);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, bytes);
  return `icon  ${APP_ICON_FILE.replaceAll('\\', '/')} ${sha256(bytes).slice(0, 16)}  (${(bytes.length / 1024).toFixed(1)} KiB)`;
}
