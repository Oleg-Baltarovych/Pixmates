// M1-16: `pnpm sprites` writes the rig's FX anchor (integer frame px, one per frame) into every animation of each
// built-in manifest, so the stage can place FX marks (M1-29) without the builder. Atlases stay as they were: the lock
// test (sprites-lock.test.ts) pins every atlas hash, so only the manifests change.
import { describe, expect, it } from 'vitest';
import { PACKS } from '../../../assets-src/packs.ts';
import { packOutput } from '../../../tools/lib/sprite-outputs.ts';
import { buildPack, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';
import { manifestSchema } from '../../../src/shared/pack.ts';

const ctx = renderContext(loadMasterPalette());

describe.each(PACKS.map((def) => [def.id, def] as const))('fx anchors in %s', (_id, def) => {
  const manifest = manifestSchema.parse(buildPack(def, ctx).manifest);

  it('every animation has one anchor per frame, equal to the rig anchor, inside the frame', () => {
    expect(typeof def.fxAnchor).toBe('function');
    for (const [name, anim] of Object.entries(manifest.animations)) {
      const expected = Array.from({ length: anim.frames }, (_, f) => {
        const [x, y] = def.fxAnchor?.(name, f) ?? [Number.NaN, Number.NaN];
        return { x, y };
      });
      expect(anim.fx, name).toEqual(expected);
      for (const p of anim.fx ?? []) {
        expect(p.x, name).toBeLessThan(manifest.frameSize.w);
        expect(p.y, name).toBeLessThan(manifest.frameSize.h);
      }
    }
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
