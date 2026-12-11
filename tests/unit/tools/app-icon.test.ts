import { describe, expect, it } from 'vitest';
import { DEFAULT_CHARACTER } from '../../../src/content/stage.ts';
import { headCrop, idleFrameRect, type IconFrames } from '../../../src/shared/head-crop.ts';
import { manifestSchema } from '../../../src/shared/pack.ts';
import { APP_ICON_SIZES, appIcon, appIconImages, pixelScale } from '../../../tools/lib/app-icon.ts';
import { decodePng, type RgbaImage } from '../../../tools/lib/png.ts';
import { buildOutput } from '../../../tools/lib/sprite-outputs.ts';
import { ATLAS_FILE, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';

/** Opaque square whose every px has its own colour (r = x, g = y), so scaling shows which source px landed where. */
function gradient(side: number): RgbaImage {
  const data = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) data.set([x, y, 7, 255], (y * side + x) * 4);
  }
  return { width: side, height: side, data };
}

const px = (image: RgbaImage, x: number, y: number): number[] => [
  ...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4),
];

describe('pixel-art scaling for icon sizes (nearest-neighbour, no blur)', () => {
  it('scales up by the largest whole factor and centres it on a transparent square', () => {
    const out = pixelScale(gradient(32), 48); // ×1, 8 px margin
    expect([out.width, out.height]).toEqual([48, 48]);
    expect(px(out, 7, 7)).toEqual([0, 0, 0, 0]);
    expect(px(out, 8, 8)).toEqual([0, 0, 7, 255]);
    expect(px(out, 39, 39)).toEqual([31, 31, 7, 255]);
    expect(px(out, 40, 40)).toEqual([0, 0, 0, 0]);
    const x8 = pixelScale(gradient(32), 256);
    expect(px(x8, 0, 0)).toEqual([0, 0, 7, 255]);
    expect(px(x8, 7, 7)).toEqual([0, 0, 7, 255]);
    expect(px(x8, 8, 15)).toEqual([1, 1, 7, 255]);
    expect(px(x8, 255, 255)).toEqual([31, 31, 7, 255]);
  });

  it('scales down by picking source px (only source colours, never a blend)', () => {
    const out = pixelScale(gradient(32), 16);
    expect(px(out, 0, 0)).toEqual([1, 1, 7, 255]); // centre sample of each 2×2 block
    expect(px(out, 15, 15)).toEqual([31, 31, 7, 255]);
    const third = pixelScale(gradient(32), 24);
    for (let i = 0; i < 24; i++) expect(px(third, i, i)[3]).toBe(255);
    expect(px(third, 23, 0)).toEqual([31, 0, 7, 255]);
  });

  it('refuses a non-square source', () => {
    expect(() => pixelScale({ width: 2, height: 1, data: new Uint8Array(8) }, 16)).toThrow(/square/);
  });
});

describe('app icon from the default character head (MD-01)', () => {
  const ctx = renderContext(loadMasterPalette());
  const pack = (): { manifest: IconFrames; atlas: RgbaImage } => {
    const output = buildOutput(DEFAULT_CHARACTER, ctx);
    const file = (path: string): Buffer => {
      const found = output.files.find((f) => f.path === path);
      if (!found) throw new Error(`${path} missing`);
      return found.bytes;
    };
    const manifest = manifestSchema.parse(JSON.parse(file('manifest.json').toString('utf8')));
    return { manifest, atlas: decodePng(file(ATLAS_FILE)) };
  };

  it('has the six plan sizes, the largest the head crop at a whole scale', () => {
    expect(APP_ICON_SIZES).toEqual([16, 24, 32, 48, 64, 256]);
    const maid = pack();
    const images = appIconImages(maid);
    expect(images.map((i) => i.width)).toEqual([...APP_ICON_SIZES]);
    const frame = idleFrameRect(maid.manifest);
    const rect = frame && headCrop(frame, maid.atlas);
    if (!rect) throw new Error('maid has no head crop');
    const big = images.at(-1);
    if (!big) throw new Error('no 256 entry');
    const k = Math.floor(256 / rect.width);
    const pad = Math.floor((256 - rect.width * k) / 2);
    // Every 256 px equals the atlas px it came from (or is transparent padding).
    for (let y = 0; y < 256; y += 5) {
      for (let x = 0; x < 256; x += 5) {
        const sx = Math.floor((x - pad) / k);
        const sy = Math.floor((y - pad) / k);
        const inside = x >= pad && y >= pad && sx < rect.width && sy < rect.height;
        expect(px(big, x, y)).toEqual(inside ? px(maid.atlas, rect.x + sx, rect.y + sy) : [0, 0, 0, 0]);
      }
    }
  });

  it('gives the same bytes from two independent builds', () => {
    expect(appIcon(pack()).equals(appIcon(pack()))).toBe(true);
  });

  it('refuses a pack without an opaque idle frame', () => {
    const empty = { width: 48, height: 56, data: new Uint8Array(48 * 56 * 4) };
    const manifest: IconFrames = { frameSize: { w: 48, h: 56 }, animations: { idle: {} }, fallbacks: {} };
    expect(() => appIconImages({ manifest, atlas: empty })).toThrow(/head/);
  });
});
