// M1-27: the frame-state gives the foot pivot (overlay DIP); the stage places the frame so the animation's anchor sits
// on it, mirrored frames flip about the pivot (feet stay put), and the top-left lands on a whole device pixel.
import { describe, expect, it } from 'vitest';
import { lowestOpaqueRow, restAnchorY, snapDip, spriteTopLeft } from '../../../src/renderer/stage/anchor.ts';
import { OPAQUE_ALPHA, type AlphaMask } from '../../../src/renderer/stage/hit-test.ts';

const base = { frameW: 48, frameH: 56, pixelDip: 3.2, dpr: 1.25 } as const;

describe('snapDip', () => {
  it('rounds a DIP coordinate to a whole device pixel', () => {
    expect(snapDip(10.3, 1.25) * 1.25).toBe(13);
    expect(snapDip(10, 1)).toBe(10);
    expect(snapDip(-3.3, 1)).toBe(-3);
  });
});

describe('spriteTopLeft', () => {
  it('puts the pack pivot (bottom centre) on the foot point', () => {
    const at = spriteTopLeft({ ...base, pivotX: 400, pivotY: 800, anchorX: 0.5, anchorY: 1, mirrored: false });
    expect(at).toEqual({ x: 400 - 24 * 3.2, y: 800 - 56 * 3.2 });
  });

  it('honours a per-animation anchor (sit_edge pivot on the seat: the legs hang below the edge)', () => {
    const at = spriteTopLeft({ ...base, pivotX: 400, pivotY: 800, anchorX: 0.5, anchorY: 0.8304, mirrored: false });
    expect(at.y + 56 * 3.2).toBeGreaterThan(800); // the frame reaches below the surface
  });

  it('puts the surface on a whole art row: a pixel-centre seat (row 46, y 46.5/56 → 0.8304) sits on row 46 top', () => {
    // M1-27 review (art): the edge must not split an art row. The rig writes joints at pixel centres (k + ½) and
    // the manifest rounds them to 4 decimals (0.8304·56 = 46.5024; 40.5/56 → 0.7232·56 = 40.4992): both land on the
    // top of their row, so the skirt stays above the edge and the legs start fully below it.
    const dpr = 1;
    const args = { ...base, dpr, pixelDip: 4, pivotX: 400, pivotY: 800, anchorX: 0.5, mirrored: false };
    expect(spriteTopLeft({ ...args, anchorY: 0.8304 }).y).toBe(800 - 46 * 4);
    expect(spriteTopLeft({ ...args, anchorY: 0.7232 }).y).toBe(800 - 40 * 4);
    // A boundary anchor stays where it is, even one rounded a hair short (46/56 → 0.8214·56 = 45.9984).
    expect(spriteTopLeft({ ...args, anchorY: 1 }).y).toBe(800 - 56 * 4);
    expect(spriteTopLeft({ ...args, anchorY: 0.8214 }).y).toBe(800 - 46 * 4);
    // At 125 % (3 device px per art px) the rows above the edge are whole art rows too, up to the device-px snap.
    const at = spriteTopLeft({
      ...base,
      pixelDip: 2.4,
      pivotX: 400,
      pivotY: 571,
      anchorX: 0.5,
      anchorY: 0.8304,
      mirrored: false,
    });
    expect(Math.abs((571 - at.y) * 1.25 - 46 * 3)).toBeLessThanOrEqual(0.5);
  });

  it('a mirrored frame flips about the pivot column, so the feet do not jump when travel turns left', () => {
    for (const anchorX of [0.25, 0.5, 0.7]) {
      const args = { ...base, dpr: 1, pixelDip: 4, pivotX: 400, pivotY: 800, anchorY: 1, anchorX };
      const right = spriteTopLeft({ ...args, mirrored: false });
      const left = spriteTopLeft({ ...args, mirrored: true });
      // Pivot column a·w from the left unmirrored; (1 − a)·w from the left of the mirrored frame (± half a device px).
      expect(Math.abs(right.x + anchorX * 48 * 4 - 400)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(left.x + (1 - anchorX) * 48 * 4 - 400)).toBeLessThanOrEqual(0.5);
    }
  });

  it('lands on whole device pixels at 125 % for any pivot (crisp nearest filtering)', () => {
    for (let x = 0; x < 20; x += 0.37) {
      const at = spriteTopLeft({
        ...base,
        pivotX: 300 + x,
        pivotY: 700 + x,
        anchorX: 0.5,
        anchorY: 1,
        mirrored: x > 10,
      });
      expect(Number.isInteger(Math.round(at.x * 1.25 * 1e6) / 1e6)).toBe(true);
      expect(Number.isInteger(Math.round(at.y * 1.25 * 1e6) / 1e6)).toBe(true);
    }
  });
});

/** An atlas mask with the given (x, y, alpha) px set. */
function mask(width: number, height: number, px: readonly (readonly [number, number, number?])[]): AlphaMask {
  const alpha = new Uint8Array(width * height);
  for (const [x, y, a = 255] of px) alpha[y * width + x] = a;
  return { width, height, alpha };
}

describe('lowestOpaqueRow (D-32: a seated anim on the floor rests on it)', () => {
  const frameSize = { w: 4, h: 6 };
  it('is the deepest opaque row over every frame of the anim (frame px), so the pose never bobs below the surface', () => {
    // Two 4 × 6 frames from (0, 6); frame 0 reaches row 3, frame 1 row 4; px outside the anim's frames never count.
    const m = mask(12, 12, [
      [1, 6 + 3],
      [5, 6 + 4],
      [9, 6 + 5], // a third frame the anim does not have
      [0, 5], // the row above the anim
      [2, 6 + 5, OPAQUE_ALPHA - 1], // faint: transparent, as for the hit-test
    ]);
    expect(lowestOpaqueRow(m, { frames: 2, origin: { x: 0, y: 6 } }, frameSize)).toBe(4);
  });

  it('an empty anim has none', () => {
    expect(lowestOpaqueRow(mask(8, 6, []), { frames: 2, origin: { x: 0, y: 0 } }, frameSize)).toBeUndefined();
  });
});

describe('restAnchorY', () => {
  it('lowest-row puts the bottom of that row on the surface and nothing opaque below it', () => {
    // The built-in seated frames: seat pivot row 46, lowest opaque row 54 of 56.
    const y = restAnchorY('lowest-row', 0.8214, 54, 56);
    const at = spriteTopLeft({
      ...base,
      dpr: 1,
      pixelDip: 3,
      pivotX: 400,
      pivotY: 1032,
      anchorX: 0.5,
      anchorY: y,
      mirrored: false,
    });
    expect(at.y + 55 * 3).toBe(1032);
  });

  it('anchor keeps the authored pivot; so does lowest-row on an empty anim', () => {
    expect(restAnchorY('anchor', 0.8214, 54, 56)).toBe(0.8214);
    expect(restAnchorY('lowest-row', 0.8214, undefined, 56)).toBe(0.8214);
  });
});
