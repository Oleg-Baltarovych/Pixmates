// M1-16: `pnpm sprites` writes the rig's FX anchor (integer frame px, one per frame) into every animation of each
// built-in manifest, so the stage can place FX marks (M1-29) without the builder. Atlases stay as they were: the lock
// test (sprites-lock.test.ts) pins every atlas hash, so only the manifests change.
import { describe, expect, it } from 'vitest';
import { PACKS } from '../../../assets-src/packs.ts';
import type { PackDef } from '../../../assets-src/lib/types.ts';
import { packOutput } from '../../../tools/lib/sprite-outputs.ts';
import { buildPack, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';
import type { RgbaImage } from '../../../tools/lib/png.ts';
import { manifestSchema } from '../../../src/shared/pack.ts';

const ctx = renderContext(loadMasterPalette());

/**
 * The anchor is the rig's skull-top joint, so it sits on or below the topmost opaque row: ears, hat brims, the
 * knight's crest and hair tufts rise above it (measured 3–8 px over the 8 built-ins). 10 px (≈ ⅙ of the 56-px
 * frame) keeps it on the head band; an anchor on the torso or in the headroom fails.
 */
const HEAD_BAND_PX = 10;

/** Opaque bounding box of a frame (alpha > 0); frames are never empty (`checkFrame`). */
function opaqueBox(image: RgbaImage): { left: number; right: number; top: number } {
  let left = image.width;
  let right = -1;
  let top = -1;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if ((image.data[(y * image.width + x) * 4 + 3] ?? 0) === 0) continue;
      if (top < 0) top = y;
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  return { left, right, top };
}

describe.each(PACKS.map((def) => [def.id, def] as const))('fx anchors in %s', (_id, def) => {
  const built = buildPack(def, ctx);
  const manifest = manifestSchema.parse(built.manifest);

  it('every animation carries anchors (count and frame bounds are the schema refinement)', () => {
    for (const [name, anim] of Object.entries(manifest.animations)) expect(anim.fx, name).toBeDefined();
  });

  it('each anchor sits over the drawn figure: inside its opaque x-range, on the head band', () => {
    for (const [name, anim] of Object.entries(manifest.animations)) {
      const frames = built.frames.get(name) ?? [];
      expect(frames, name).toHaveLength(anim.frames);
      frames.forEach((image, f) => {
        const p = anim.fx?.[f];
        const box = opaqueBox(image);
        const at = `${name}/${String(f)}: anchor ${JSON.stringify(p)} box ${JSON.stringify(box)}`;
        expect(p, at).toBeDefined();
        if (!p) return;
        expect(p.x, at).toBeGreaterThanOrEqual(box.left);
        expect(p.x, at).toBeLessThanOrEqual(box.right);
        expect(p.y, at).toBeGreaterThanOrEqual(box.top);
        expect(p.y - box.top, at).toBeLessThanOrEqual(HEAD_BAND_PX);
      });
    }
  });
});

describe('buildPack rejects an fx anchor outside the frame', () => {
  const base = PACKS[0];
  if (!base) throw new Error('no packs');
  const anim = Object.keys(base.animations)[0] ?? '';
  const withAnchor = (point: readonly [number, number]): PackDef => ({
    ...base,
    render: base.render.bind(base),
    fxAnchor: (name, frame) => (name === anim && frame === 0 ? point : (base.fxAnchor?.(name, frame) ?? [0, 0])),
  });
  const { w, h } = base.frameSize;
  it.each([
    [-1, 0],
    [0, -1],
    [w, 0],
    [0, h],
  ] as const)('anchor %i,%i', (x, y) => {
    expect(() => buildPack(withAnchor([x, y]), ctx)).toThrow(`${base.id}/${anim}/0: fx anchor outside frame`);
  });
  it('accepts the corners', () => {
    expect(() => buildPack(withAnchor([w - 1, h - 1]), ctx)).not.toThrow();
  });
});

describe('fx anchors are deterministic', () => {
  it('the same pack builds to the same manifest bytes twice', () => {
    const def = PACKS[0];
    if (!def) throw new Error('no packs');
    const a = packOutput(def, ctx).files.find((f) => f.path === 'manifest.json');
    const b = packOutput(def, ctx).files.find((f) => f.path === 'manifest.json');
    expect(a?.bytes.toString('utf8')).toContain('"fx"');
    expect(b?.bytes.equals(a?.bytes ?? Buffer.alloc(0))).toBe(true);
  });
});
