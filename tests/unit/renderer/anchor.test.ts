// M1-27: the frame-state gives the foot pivot (overlay DIP); the stage places the frame so the animation's anchor sits
// on it, mirrored frames flip about the pivot (feet stay put), and the top-left lands on a whole device pixel.
import { describe, expect, it } from 'vitest';
import { snapDip, spriteTopLeft } from '../../../src/renderer/stage/anchor.ts';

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
    expect(at.y).toBe(snapDip(800 - 0.8304 * 56 * 3.2, 1.25));
    expect(at.y + 56 * 3.2).toBeGreaterThan(800); // the frame reaches below the surface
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
