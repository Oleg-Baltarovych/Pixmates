// M1-32: `Body.frameProps` — a signature animation's prop masks (RIG.md «Body opt-ins»; the vampire's raised cloak in
// `cloak_hide`): one authored mask per frame on a joint, stamped over the whole figure with its own tones; a frame
// without one renders exactly as the body without the opt-in. Built on dummy B (front).
import { describe, expect, it } from 'vitest';
import { ANIMS } from '../../../assets-src/rig/anims/index.ts';
import { createRigRenderer } from '../../../assets-src/rig/compose.ts';
import { DUMMY_B } from '../../../assets-src/rig/dummies.ts';
import type { Body, FrameProp, RigAnim } from '../../../assets-src/rig/types.ts';
import { validateBody } from '../../../assets-src/rig/validate.ts';
import { loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';

const palette = loadMasterPalette();
const ctx = renderContext(palette);
const STARTLE = ANIMS.find((a) => a.name === 'startle');
if (!STARTLE) throw new Error('no startle');
const startle: RigAnim = STARTLE;

/**
 * Frames 1 and 4 (no squash) carry a 6 × 4 plate of the trim slot's base tone (`t`), top-left 3 px left of and 12 px
 * above the root joint.
 */
const PLATE = { mask: ['tttttt', 'tttttt', 'tttttt', 'tttttt'], at: [-3, -12] } as const;
const PROP: FrameProp = { joint: 'root', frames: [null, PLATE, null, null, PLATE] };
const PLAIN: Body = { ...DUMMY_B, id: 'rig-dummy-frame-prop' };
const PROPPED: Body = { ...PLAIN, frameProps: { startle: PROP } };
const rgba = (body: Body, f: number): Uint8Array => createRigRenderer(body).render(startle, f, ctx).data;
const trim = palette.ramps.get(DUMMY_B.outfit.trim.ramp)?.[DUMMY_B.outfit.trim.tones[2]];

describe('Body.frameProps (M1-32)', () => {
  it('stamps the frame mask over the figure, on the joint, with its own tone', () => {
    for (const f of [1, 4]) {
      const r = createRigRenderer(PROPPED);
      const root = r.joints(startle, f).root;
      const { data, width } = r.render(startle, f, ctx);
      const x0 = Math.round(root[0]) - 3;
      const y0 = Math.round(root[1]) - 12;
      for (let y = y0; y < y0 + 4; y++) {
        for (let x = x0; x < x0 + 6; x++) {
          const i = (y * width + x) * 4;
          const rgb = ((data[i] ?? 0) << 16) | ((data[i + 1] ?? 0) << 8) | (data[i + 2] ?? 0);
          expect(rgb, `f${String(f)} ${String(x)},${String(y)}`).toBe(trim);
        }
      }
      expect(Buffer.from(data).equals(Buffer.from(rgba(PLAIN, f)))).toBe(false);
    }
  });

  it('leaves a frame without a mask byte-identical to the body without the opt-in', () => {
    for (const f of [0, 2, 3]) expect(Buffer.from(rgba(PROPPED, f)).equals(Buffer.from(rgba(PLAIN, f)))).toBe(true);
  });

  it('fails validation for an unknown animation, a wrong frame count or a bad mask char', () => {
    const bad = (frameProps: NonNullable<Body['frameProps']>): (() => void) => {
      return () => {
        validateBody({ ...DUMMY_B, frameProps }, ANIMS, 56);
      };
    };
    expect(bad({ startle: PROP })).not.toThrow();
    expect(bad({ nope: PROP })).toThrow(/frameProps names "nope", not an animation of the pack/);
    expect(bad({ startle: { ...PROP, frames: [PLATE] } })).toThrow(/frameProps\.startle has 1 frames, the animation 5/);
    expect(bad({ startle: { ...PROP, frames: [null, { mask: ['t#'], at: [0, 0] }, null, null, null] } })).toThrow(
      /unknown mask char "#"/,
    );
  });

  it('fails validation for a mask on a frame that is not front, or on an unknown joint', () => {
    const TURN = ANIMS.find((a) => a.name === 'turn');
    if (!TURN) throw new Error('no turn');
    expect(TURN.frames[1]?.view).toBe('q34');
    const check = (frameProps: NonNullable<Body['frameProps']>): (() => void) => {
      return () => {
        validateBody({ ...DUMMY_B, frameProps }, ANIMS, 56);
      };
    };
    expect(check({ turn: { joint: 'root', frames: [PLATE, null] } })).not.toThrow();
    expect(check({ turn: { joint: 'root', frames: [null, PLATE] } })).toThrow(/frameProps\.turn\/1 is not front/);
    const notAJoint: string = 'tail';
    const joint = notAJoint as FrameProp['joint']; // deliberately not a rig joint: the validator must reject it
    expect(check({ startle: { ...PROP, joint } })).toThrow(/frameProps\.startle names joint "tail", not a rig joint/);
  });

  it('fails validation when a placed mask px lands outside the frame', () => {
    const r = createRigRenderer(DUMMY_B);
    const w = 48;
    const h = 56;
    const check = (f: number, at: readonly [number, number]): (() => void) => {
      const frames = startle.frames.map((_, i) => (i === f ? { mask: PLATE.mask, at } : null));
      return () => {
        validateBody({ ...DUMMY_B, frameProps: { startle: { joint: 'root', frames } } }, ANIMS, h);
      };
    };
    const [rx, ry] = r.joints(startle, 1).root.map(Math.round) as [number, number];
    // Flush with the frame's top-left and bottom-right corners: inside.
    expect(check(1, [-rx, -ry])).not.toThrow();
    expect(check(1, [w - 6 - rx, h - 4 - ry])).not.toThrow();
    // One px past each edge.
    for (const at of [
      [-rx - 1, -ry],
      [-rx, -ry - 1],
      [w - 5 - rx, -ry],
      [-rx, h - 3 - ry],
    ] as const) {
      expect(check(1, at), String(at)).toThrow(/frameProps\.startle\/1 has px outside the 48 × 56 frame/);
    }
    // Transparent `.` px may hang over the edge.
    const dotted = startle.frames.map((_, i) =>
      i === 1 ? { mask: ['.tt', '.tt'], at: [-rx - 1, -ry] as const } : null,
    );
    expect(() => {
      validateBody({ ...DUMMY_B, frameProps: { startle: { joint: 'root', frames: dotted } } }, ANIMS, h);
    }).not.toThrow();
  });
});
