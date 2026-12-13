import { describe, expect, it } from 'vitest';
import { HEAD_CORE, ICON_16, ICON_24, ICON_CHARACTER } from '../../../assets-src/icon/maid.ts';
import { DEFAULT_CHARACTER } from '../../../src/content/stage.ts';
import { manifestSchema } from '../../../src/shared/pack.ts';
import {
  APP_ICON_SIZES,
  appIcon,
  appIconImages,
  iconHead,
  liftEdges,
  maskImage,
  pixelScale,
} from '../../../tools/lib/app-icon.ts';
import { decodePng, type RgbaImage } from '../../../tools/lib/png.ts';
import { buildOutput } from '../../../tools/lib/sprite-outputs.ts';
import { ATLAS_FILE, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';
import type { IconFrames } from '../../../src/shared/head-crop.ts';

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

const opaqueColours = (image: RgbaImage): Set<number> => {
  const out = new Set<number>();
  for (let i = 0; i < image.data.length; i += 4) {
    const [r = 0, g = 0, b = 0, a = 0] = image.data.subarray(i, i + 4);
    if (a > 0) out.add((r << 16) | (g << 8) | b);
  }
  return out;
};

const palette = loadMasterPalette();

describe('pixel-art scaling for icon sizes (nearest-neighbour, whole factors)', () => {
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

  it('refuses a non-square source and scaling down', () => {
    expect(() => pixelScale({ width: 2, height: 1, data: new Uint8Array(8) }, 16)).toThrow(/square/);
    expect(() => pixelScale(gradient(32), 16)).toThrow(/up/);
  });
});

describe('icon edge lift', () => {
  it('lifts the plum outline one shade only where it touches transparency', () => {
    const plum = palette.ramps.get('hair_plum') ?? [];
    const [dark = 0, mid = 0, light = 0] = plum.slice(1, 4);
    const rgba = (rgb: number): number[] => [rgb >> 16, (rgb >> 8) & 0xff, rgb & 0xff, 255];
    // 3 × 3 of plum (mid) with a dark-plum centre, inside a transparent 5 × 5.
    const data = new Uint8Array(5 * 5 * 4);
    for (let y = 1; y <= 3; y++)
      for (let x = 1; x <= 3; x++) data.set(rgba(x === 2 && y === 2 ? dark : mid), (y * 5 + x) * 4);
    const out = liftEdges({ width: 5, height: 5, data }, palette);
    expect(px(out, 1, 1)).toEqual(rgba(light));
    expect(px(out, 2, 1)).toEqual(rgba(light));
    expect(px(out, 2, 2)).toEqual(rgba(dark)); // enclosed: unchanged
    expect(px(out, 0, 0)).toEqual([0, 0, 0, 0]);
  });
});

describe('app icon from the default character (MD-01)', () => {
  const ctx = renderContext(palette);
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
  const maid = pack();
  const images = appIconImages(maid, palette);
  const bySide = (side: number): RgbaImage => {
    const found = images.find((i) => i.width === side);
    if (!found) throw new Error(`no ${String(side)} entry`);
    return found;
  };

  it('draws the default character', () => {
    expect(ICON_CHARACTER).toBe(DEFAULT_CHARACTER);
  });

  it('has the six plan sizes, 16 and 24 the authored frames in colours of the 32-px head', () => {
    expect(APP_ICON_SIZES).toEqual([16, 24, 32, 48, 64, 256]);
    expect(images.map((i) => [i.width, i.height])).toEqual(APP_ICON_SIZES.map((s) => [s, s]));
    expect(bySide(16)).toEqual(maskImage(ICON_16, palette));
    expect(bySide(24)).toEqual(maskImage(ICON_24, palette));
    const head = opaqueColours(iconHead(maid));
    for (const side of [16, 24]) {
      const colours = [...opaqueColours(bySide(side))];
      expect(colours.length).toBeGreaterThan(8);
      expect(colours.filter((c) => !head.has(c))).toEqual([]);
    }
  });

  it('keeps the 32 / 64 / 256 entries the edge-lifted head at ×1 / ×2 / ×8', () => {
    const head = liftEdges(iconHead(maid), palette);
    expect(head.width).toBe(32);
    expect(bySide(32)).toEqual(head);
    for (const side of [64, 256]) {
      const k = side / 32;
      const big = bySide(side);
      for (let y = 0; y < side; y += 3) {
        for (let x = 0; x < side; x += 3) expect(px(big, x, y)).toEqual(px(head, Math.floor(x / k), Math.floor(y / k)));
      }
    }
  });

  it('makes 48 the head core ×2', () => {
    const head = liftEdges(iconHead(maid), palette);
    const big = bySide(48);
    expect(HEAD_CORE.side * 2).toBe(48);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        expect(px(big, x, y)).toEqual(px(head, HEAD_CORE.x + Math.floor(x / 2), HEAD_CORE.y + Math.floor(y / 2)));
      }
    }
  });

  it('lifts only ear-outline px of the head (the tray keeps the pack colours)', () => {
    const raw = iconHead(maid);
    const lifted = liftEdges(raw, palette);
    let changed = 0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        if (px(raw, x, y).join() === px(lifted, x, y).join()) continue;
        changed++;
        expect(y).toBeLessThan(8); // the ears sit in the head's top rows
      }
    }
    expect(changed).toBeGreaterThan(4);
  });

  it('gives the same bytes from two independent builds', () => {
    expect(appIcon(pack(), palette).equals(appIcon(pack(), palette))).toBe(true);
  });

  it('refuses a pack without an opaque idle frame and a malformed mask', () => {
    const empty = { width: 48, height: 56, data: new Uint8Array(48 * 56 * 4) };
    const manifest: IconFrames = { frameSize: { w: 48, h: 56 }, animations: { idle: {} }, fallbacks: {} };
    expect(() => appIconImages({ manifest, atlas: empty }, palette)).toThrow(/head/);
    expect(() => maskImage(['..', '.'], palette)).toThrow(/row 1/);
    expect(() => maskImage(['.#', '..'], palette)).toThrow(/legend/);
  });
});
