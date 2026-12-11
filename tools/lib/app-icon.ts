// The app icon (MD-01, owner Q6): the default character's head crop (src/shared/head-crop.ts, the tray icon's crop)
// scaled as pixel art — nearest-neighbour by whole factors only, never a blend — for 32 / 64 / 256, its 24-px core ×2
// for 48, and hand-authored 16 / 24 frames (assets-src/icon/, art-director round 1: point-sampling the head down
// broke it), packed as one ICO. `pnpm sprites` writes it after the packs (build-sprites.ts);
// `node tools/build-icon.ts` rewrites only the icon.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EDGE_LIFT, HEAD_CORE, ICON_16, ICON_24, ICON_CHARACTER, ICON_LEGEND } from '../../assets-src/icon/maid.ts';
import type { Palette } from '../../assets-src/lib/palette.ts';
import { DEFAULT_CHARACTER } from '../../src/content/stage.ts';
import { headCrop, idleFrameRect, type IconFrames } from '../../src/shared/head-crop.ts';
import { manifestSchema } from '../../src/shared/pack.ts';
import { encodeIco } from './ico.ts';
import { decodePng, type RgbaImage } from './png.ts';
import { ATLAS_FILE, loadMasterPalette, ROOT, sha256 } from './sprites.ts';

// The authored frames draw ICON_CHARACTER: a new DEFAULT_CHARACTER fails typecheck here until it gets its own frames.
const DRAWN: typeof ICON_CHARACTER = DEFAULT_CHARACTER;

/** Shell sizes: small icons (16, 24 at 150 %), taskbar / 32, Explorer 48 / 64, large and jumbo 256. */
export const APP_ICON_SIZES = [16, 24, 32, 48, 64, 256] as const;

type Pack = { readonly manifest: IconFrames; readonly atlas: RgbaImage };

/** A square source scaled up by the largest whole factor and centred on a transparent square of `side`. */
export function pixelScale(src: RgbaImage, side: number): RgbaImage {
  if (src.width !== src.height) throw new RangeError('pixelScale needs a square source');
  const k = Math.floor(side / src.width);
  if (k < 1) throw new RangeError(`pixelScale only scales up (${String(src.width)} → ${String(side)})`);
  const data = new Uint8Array(side * side * 4);
  const shown = src.width * k;
  const pad = Math.floor((side - shown) / 2);
  for (let y = 0; y < shown; y++) {
    for (let x = 0; x < shown; x++) {
      const from = (Math.floor(y / k) * src.width + Math.floor(x / k)) * 4;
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

function colour(palette: Palette, ramp: string, index: number): number {
  const rgb = palette.ramps.get(ramp)?.[index];
  if (rgb === undefined) throw new Error(`icon colour ${ramp}[${String(index)}] is not in the palette`);
  return rgb;
}

/** An authored square mask (assets-src/icon/) through ICON_LEGEND and the palette; throws on a bad row or char. */
export function maskImage(rows: readonly string[], palette: Palette): RgbaImage {
  const side = rows.length;
  const data = new Uint8Array(side * side * 4);
  rows.forEach((row, y) => {
    if (row.length !== side) throw new RangeError(`icon mask row ${String(y)} is not ${String(side)} px`);
    for (let x = 0; x < side; x++) {
      const ch = row.charAt(x);
      if (ch === '.') continue;
      const entry = ICON_LEGEND[ch];
      if (!entry) throw new Error(`icon mask char "${ch}" at row ${String(y)}, col ${String(x)} is not in the legend`);
      const rgb = colour(palette, entry[0], entry[1]);
      data.set([rgb >> 16, (rgb >> 8) & 0xff, rgb & 0xff, 255], (y * side + x) * 4);
    }
  });
  return { width: side, height: side, data };
}

/** EDGE_LIFT colours one shade lighter where the px touches transparency or the image edge (4-neighbours). */
export function liftEdges(image: RgbaImage, palette: Palette): RgbaImage {
  const lift = new Map(EDGE_LIFT.map(([ramp, i]) => [colour(palette, ramp, i), colour(palette, ramp, i + 1)]));
  const data = image.data.slice();
  const clear = (x: number, y: number): boolean =>
    x < 0 || y < 0 || x >= image.width || y >= image.height || image.data[(y * image.width + x) * 4 + 3] === 0;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const at = (y * image.width + x) * 4;
      const [r = 0, g = 0, b = 0, a = 0] = image.data.subarray(at, at + 4);
      const to = a === 0 ? undefined : lift.get((r << 16) | (g << 8) | b);
      if (to === undefined) continue;
      if (clear(x - 1, y) || clear(x + 1, y) || clear(x, y - 1) || clear(x, y + 1)) {
        data.set([to >> 16, (to >> 8) & 0xff, to & 0xff], at);
      }
    }
  }
  return { width: image.width, height: image.height, data };
}

/** The pack's idle head crop (atlas px); throws when the pack has no opaque idle frame. */
export function iconHead(pack: Pack): RgbaImage {
  const frame = idleFrameRect(pack.manifest);
  const rect = frame && headCrop(frame, pack.atlas);
  if (!rect) throw new Error('the pack has no idle head to crop for the app icon');
  return crop(pack.atlas, rect.x, rect.y, rect.width);
}

/** One image per APP_ICON_SIZES entry: authored 16 / 24, the edge-lifted head ×1 / ×2 / ×8, its core ×2 for 48. */
export function appIconImages(pack: Pack, palette: Palette): RgbaImage[] {
  const head = liftEdges(iconHead(pack), palette);
  const core = crop(head, HEAD_CORE.x, HEAD_CORE.y, HEAD_CORE.side);
  const images: Record<(typeof APP_ICON_SIZES)[number], RgbaImage> = {
    16: maskImage(ICON_16, palette),
    24: maskImage(ICON_24, palette),
    32: pixelScale(head, 32),
    48: pixelScale(core, 48),
    64: pixelScale(head, 64),
    256: pixelScale(head, 256),
  };
  return APP_ICON_SIZES.map((side) => images[side]);
}

/** The ICO bytes of `appIconImages`. Same pack and palette → same bytes. */
export const appIcon = (pack: Pack, palette: Palette): Buffer => encodeIco(appIconImages(pack, palette));

/** Where the generated icon goes (git-ignored; electron-builder `win.icon`). */
export const APP_ICON_FILE = join('build', 'icon.ico');

/**
 * Writes APP_ICON_FILE from the default pack as `pnpm sprites` wrote it to resources/characters/ and returns a
 * `pnpm sprites`-style log line (path, hash, size).
 */
export function writeAppIcon(): string {
  const dir = join(ROOT, 'resources', 'characters', DRAWN);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  const pack = { manifest, atlas: decodePng(readFileSync(join(dir, ATLAS_FILE))) };
  const bytes = appIcon(pack, loadMasterPalette());
  const out = join(ROOT, APP_ICON_FILE);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, bytes);
  return `icon  ${APP_ICON_FILE.replaceAll('\\', '/')} ${sha256(bytes).slice(0, 16)}  (${(bytes.length / 1024).toFixed(1)} KiB)`;
}
