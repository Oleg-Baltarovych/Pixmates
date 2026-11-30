// D-33 (plan 2026-11-30-m1-switch-poof, criterion 1): the switch cover `poof` in the FX atlas. Frames 1–2 hide every
// opaque px of every frame of each built-in pack's base idle when placed from the foot pivot by `FX_COVER_OFFSET_ART`
// (the swap happens under them); frame 3 opens holes, frame 4 leaves most of the body clear; palette-only, binary
// alpha, deterministic; the core's `COVER_PLAY` equals the built strip.
import { describe, expect, it } from 'vitest';
import { PACKS } from '../../../assets-src/packs.ts';
import { COVER_TONES, FX_COVERS, POOF } from '../../../assets-src/fx/cover.ts';
import {
  COVER_PLAY,
  FX_COVER_OFFSET_ART,
  SPRITE_FRAME_HEIGHT_ART,
  SPRITE_FRAME_WIDTH_ART,
} from '../../../src/content/stage.ts';
import { FX_LIMITS, fxManifestSchema } from '../../../src/shared/pack.ts';
import { decodePng, type RgbaImage } from '../../../tools/lib/png.ts';
import { buildFx, buildPack, deepestTones, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';

const palette = loadMasterPalette();
const ctx = renderContext(palette);
const fx = buildFx(ctx);
const manifest = fxManifestSchema.parse(fx.manifest);
const cover = manifest.covers['poof'];
const atlas = decodePng(fx.atlas);

const alphaAt = (img: RgbaImage, x: number, y: number): number => img.data[(y * img.width + x) * 4 + 3] ?? 0;

/** Frame `f` of the built `poof` strip, cut from the atlas PNG (what the stage draws). */
function coverFrame(f: number): RgbaImage {
  if (!cover) throw new Error('no poof cover');
  const { w, h } = cover.frameSize;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const from = ((cover.origin.y + y) * atlas.width + cover.origin.x + f * w) * 4;
    data.set(atlas.data.subarray(from, from + w * 4), y * w * 4);
  }
  return { width: w, height: h, data };
}

/** Character frame px (foot pivot at (24, 56), ADR 012) → cover frame px, by the stage's placement rule. */
function toCover(x: number, y: number): { x: number; y: number } {
  if (!cover) throw new Error('no poof cover');
  const pivotX = SPRITE_FRAME_WIDTH_ART / 2;
  const pivotY = SPRITE_FRAME_HEIGHT_ART;
  const centreX = Math.floor(cover.frameSize.w / 2);
  const centreY = Math.floor(cover.frameSize.h / 2);
  return { x: x - pivotX - FX_COVER_OFFSET_ART.poof.x + centreX, y: y - pivotY - FX_COVER_OFFSET_ART.poof.y + centreY };
}

/** Every opaque px of every frame of each built-in pack's base idle (manifest `fallbacks.idle`, as the core picks). */
const IDLE_PX = PACKS.map((def) => {
  const built = buildPack(def, ctx);
  const idle = (built.manifest as { fallbacks: Record<string, string> }).fallbacks['idle'] ?? 'idle_a';
  const px: { x: number; y: number }[] = [];
  for (const img of built.frames.get(idle) ?? [])
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) if (alphaAt(img, x, y) > 0) px.push({ x, y });
  return { id: def.id, px };
});

describe('switch cover poof (D-33)', () => {
  it('is in the FX manifest: 5 frames @ 12 fps, once, ≤ 48 × 56 — exactly COVER_PLAY', () => {
    expect(cover).toBeDefined();
    if (!cover) return;
    expect({ frames: cover.frames, fps: cover.fps }).toEqual({ frames: COVER_PLAY.frames, fps: COVER_PLAY.fps });
    expect(cover.loop).toBe(false);
    expect(cover.frameSize.w).toBeLessThanOrEqual(FX_LIMITS.coverMax.w);
    expect(cover.frameSize.h).toBeLessThanOrEqual(FX_LIMITS.coverMax.h);
    expect(FX_COVERS.map((c) => c.name)).toEqual(Object.keys(manifest.covers));
  });

  it.each(IDLE_PX.map((p) => [p.id, p.px] as const))(
    'frames coverFrom…coverTo−1 are opaque over every idle px of %s',
    (_id, px) => {
      expect(px.length).toBeGreaterThan(0);
      const opaque = Array.from(
        { length: COVER_PLAY.coverTo - COVER_PLAY.coverFrom },
        (_, i) => COVER_PLAY.coverFrom + i,
      );
      expect(opaque.length).toBeGreaterThan(0);
      for (const f of opaque) {
        const img = coverFrame(f);
        const missed = px.filter(({ x, y }) => {
          const at = toCover(x, y);
          return at.x < 0 || at.y < 0 || at.x >= img.width || at.y >= img.height || alphaAt(img, at.x, at.y) !== 255;
        });
        expect(missed, `frame ${String(f)}`).toEqual([]);
      }
    },
  );

  it('frame 3 has holes inside its bbox; frame 4 covers < 35 % of the body px', () => {
    const f3 = coverFrame(3);
    let top = f3.height;
    let bottom = -1;
    let left = f3.width;
    let right = -1;
    for (let y = 0; y < f3.height; y++)
      for (let x = 0; x < f3.width; x++)
        if (alphaAt(f3, x, y) > 0) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
          left = Math.min(left, x);
          right = Math.max(right, x);
        }
    // A hole: a transparent px enclosed on all four sides by opaque px somewhere along its row and column.
    let holes = 0;
    for (let y = top; y <= bottom; y++)
      for (let x = left; x <= right; x++) {
        if (alphaAt(f3, x, y) > 0) continue;
        const run = (dx: number, dy: number): boolean => {
          for (let i = 1; ; i++) {
            const nx = x + dx * i;
            const ny = y + dy * i;
            if (nx < left || ny < top || nx > right || ny > bottom) return false;
            if (alphaAt(f3, nx, ny) > 0) return true;
          }
        };
        if (run(1, 0) && run(-1, 0) && run(0, 1) && run(0, -1)) holes++;
      }
    expect(holes).toBeGreaterThan(0);

    const f4 = coverFrame(4);
    const body = new Set(IDLE_PX.flatMap((p) => p.px.map(({ x, y }) => `${String(x)},${String(y)}`)));
    let covered = 0;
    for (const key of body) {
      const [x = 0, y = 0] = key.split(',').map(Number);
      const at = toCover(x, y);
      if (at.x >= 0 && at.y >= 0 && at.x < f4.width && at.y < f4.height && alphaAt(f4, at.x, at.y) > 0) covered++;
    }
    expect(covered / body.size).toBeLessThan(0.35);
  });

  it('is palette-only with binary alpha, a coloured outline (never #000), lit from the cool ramps', () => {
    const colors = new Set<number>();
    for (let f = 0; f < POOF.frames.length; f++) {
      const img = coverFrame(f);
      for (let i = 0; i < img.data.length; i += 4) {
        const a = img.data[i + 3] ?? 0;
        expect([0, 255]).toContain(a);
        if (a === 0) continue;
        colors.add(((img.data[i] ?? 0) << 16) | ((img.data[i + 1] ?? 0) << 8) | (img.data[i + 2] ?? 0));
      }
    }
    for (const c of colors) expect(palette.colors.has(c), c.toString(16)).toBe(true);
    expect(colors.has(0)).toBe(false);
    // Selective outline: two outline tones, neither the deepest (near-black) tone of any ramp.
    const [lineRamp, lineTone] = COVER_TONES.line;
    expect(lineTone).toBeGreaterThan(0);
    expect(COVER_TONES.lineLit).not.toEqual(COVER_TONES.line);
    const deep = deepestTones(palette);
    const line = palette.ramps.get(lineRamp)?.[lineTone];
    expect(line !== undefined && !deep.has(line)).toBe(true);
    expect(colors.size).toBeGreaterThanOrEqual(5);
  });

  it('builds deterministically into an FX atlas ≤ 512² and fx.png ≤ 64 KiB', () => {
    expect(buildFx(ctx).sha256).toBe(fx.sha256);
    expect(atlas.width).toBeLessThanOrEqual(FX_LIMITS.atlasMax);
    expect(atlas.height).toBeLessThanOrEqual(FX_LIMITS.atlasMax);
    expect(fx.atlas.length).toBeLessThanOrEqual(64 * 1024);
  });
});
