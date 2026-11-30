// M-ART MA-68 (docs/art/vampire.md, owner pick 2026-11-27: variant A + C's fan collar + a widow's peak, D-23):
// `pixmates.vampire` — the chibi count. Pack build, headroom, the arm-over-torso gate, the costume materials on every
// frame, crimson only in the eyes, the paired fangs in neutral, the widow's peak and the open forehead, the collar
// bounds (R-V2), gold kept inside the costume (no edge trim), the normal face (blush only on happy and petted) and the
// q34 owner rules. Ramp gates: vampire-palette.test.ts.
import { describe, expect, it } from 'vitest';
import { createVampirePack, VAMPIRE, VAMPIRE_ANIMS } from '../../../assets-src/characters/vampire/body.ts';
import { COLLAR, HEAD, HEAD_Q34 } from '../../../assets-src/characters/vampire/masks.ts';
import { LEGEND, type Mask } from '../../../assets-src/lib/mask.ts';
import { ANIMS } from '../../../assets-src/rig/anims/index.ts';
import { armTorsoContrast, armTorsoProblems } from '../../../assets-src/rig/checks.ts';
import { ARM_LABEL, bodyViewOf, createRigRenderer } from '../../../assets-src/rig/compose.ts';
import type { Body, RigAnim } from '../../../assets-src/rig/types.ts';
import { COLLAR_MAX, validateBody } from '../../../assets-src/rig/validate.ts';
import { CURSOR_REACTIONS } from '../../../src/content/behavior.ts';
import { checkStrips, facingOf, manifestSchema } from '../../../src/shared/pack.ts';
import { ATLAS_FILE, buildPack, deepestTones, loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';

const palette = loadMasterPalette();
const ctx = renderContext(palette);
const renderer = createRigRenderer(VAMPIRE);
const anim = (name: string): RigAnim => {
  const a = VAMPIRE_ANIMS.find((x) => x.name === name);
  if (!a) throw new Error(name);
  return a;
};
const Q34 = VAMPIRE.views?.q34;
if (!Q34) throw new Error('vampire has no q34 view');
const Q34_VIEW = Q34;
const ramp = (name: string): readonly number[] => palette.ramps.get(name) ?? [];
const rgbAt = (data: Uint8Array, i: number): number =>
  ((data[i * 4] ?? 0) << 16) | ((data[i * 4 + 1] ?? 0) << 8) | (data[i * 4 + 2] ?? 0);
/** Per px of a frame: the ramp name and step (undefined = transparent). */
const pixels = (
  name: string,
  f: number,
): { w: number; h: number; at: (x: number, y: number) => readonly [string, number] | undefined } => {
  const { image } = renderer.renderLabeled(anim(name), f, ctx);
  const names = [...palette.ramps.keys()];
  return {
    w: image.width,
    h: image.height,
    at: (x, y) => {
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) return undefined;
      const i = y * image.width + x;
      if (!image.data[i * 4 + 3]) return undefined;
      const rgb = rgbAt(image.data, i);
      for (const n of names) {
        const s = ramp(n).indexOf(rgb);
        if (s >= 0) return [n, s];
      }
      return ['?', -1];
    },
  };
};
const rampPx = (name: string, f: number, rampName: string): [number, number][] => {
  const p = pixels(name, f);
  const out: [number, number][] = [];
  for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) if (p.at(x, y)?.[0] === rampName) out.push([x, y]);
  return out;
};
const allFrames = (): [string, number][] =>
  VAMPIRE_ANIMS.flatMap((a) => a.frames.map((_, f): [string, number] => [a.name, f]));
const slotOf = (c: string): string | undefined => LEGEND[c]?.[0];

describe('pixmates.vampire pack (D-20 chibi, normal face)', () => {
  it('builds the 16 shared animations + cloak_hide at 48 × 56 within 1024², walk facing right, deterministically', () => {
    const built = buildPack(createVampirePack(), ctx);
    const m = manifestSchema.parse(built.manifest);
    expect(m.frameSize).toEqual({ w: 48, h: 56 });
    expect(Object.keys(m.animations)).toEqual([...ANIMS.map((a) => a.name), 'cloak_hide']);
    expect(facingOf(m.animations['walk'] ?? {})).toBe('right');
    expect(checkStrips(m, new Map([[ATLAS_FILE, built.atlasSize]]))).toEqual([]);
    expect(buildPack(createVampirePack(), ctx).sha256).toBe(built.sha256);
  });
  it('keeps rows 0–1 clear in every frame, and ≥ 8 headroom rows over the slicked crown at rest', () => {
    const topRow = (name: string, f: number): number => {
      const { image } = renderer.renderLabeled(anim(name), f, ctx);
      for (let y = 0; y < image.height; y++)
        for (let x = 0; x < image.width; x++) if (image.data[(y * image.width + x) * 4 + 3]) return y;
      return image.height;
    };
    for (const [name, f] of allFrames()) expect(topRow(name, f), `${name}/${String(f)}`).toBeGreaterThanOrEqual(2);
    expect(topRow('idle_a', 0)).toBeGreaterThanOrEqual(8);
  });
  it('passes the arm-over-torso gate on every frame', () => {
    const deepest = deepestTones(palette);
    const problems = VAMPIRE_ANIMS.flatMap((a) =>
      a.frames.flatMap((_, f) => {
        const { image, labels } = renderer.renderLabeled(a, f, ctx);
        const far = bodyViewOf(a, f) === 'q34' ? ('R' as const) : undefined;
        return armTorsoProblems(armTorsoContrast(image, labels, deepest), far ? { far } : undefined).map(
          (p) => `${a.name}/${String(f)}: ${p}`,
        );
      }),
    );
    expect(problems).toEqual([]);
  });
});

describe('costume materials (vampire.md §1–3, ART-BIBLE §12)', () => {
  it.each([
    ['cloth_midnight', 'cloak, waistcoat, sleeves, trousers, shoes'],
    ['cloth_ochre', 'old gold: collar face, buttons, cloak corners, buckle'],
    ['cloth_cream', 'shirt, ascot, moonstone, cuffs'],
    ['hair_black', 'slicked hair'],
    ['skin', 'face and hands'],
  ])('shows %s (%s) on every frame', (rampName) => {
    for (const [name, f] of allFrames())
      expect(rampPx(name, f, rampName).length, `${name}/${String(f)}`).toBeGreaterThan(0);
  });
  it('never uses goth’s plum-black or garnet, ronin’s vermilion, coder’s mustard or onyx (cast uniqueness)', () => {
    for (const r of ['cloth_black', 'gem_garnet', 'lacquer_red', 'cloth_mustard', 'cloth_onyx']) {
      for (const [name, f] of allFrames()) expect(rampPx(name, f, r), `${r} ${name}/${String(f)}`).toEqual([]);
    }
  });
});

describe('crimson eyes and fangs (vampire.md §4, owner Q2 / Q3)', () => {
  it('puts crimson (fx_red) only inside the eye band of the face, on every frame, and shows it on open eyes', () => {
    for (const [name, f] of allFrames()) {
      const [fx, fy] = renderer.joints(anim(name), f).face;
      for (const [x, y] of rampPx(name, f, 'fx_red')) {
        expect(x - Math.round(fx), `${name}/${String(f)} x ${String(x)}`).toBeGreaterThanOrEqual(0);
        expect(x - Math.round(fx), `${name}/${String(f)} x ${String(x)}`).toBeLessThan(20);
        expect(y - Math.round(fy), `${name}/${String(f)} y ${String(y)}`).toBeGreaterThanOrEqual(2);
        // Eye rows 4–8 under the face joint; the land squash stamps the face 2 rows lower (10).
        expect(y - Math.round(fy), `${name}/${String(f)} y ${String(y)}`).toBeLessThanOrEqual(10);
      }
    }
    expect(rampPx('idle_a', 0, 'fx_red').length).toBeGreaterThanOrEqual(16);
    expect(rampPx('walk', 1, 'fx_red').length).toBeGreaterThanOrEqual(8);
  });
  it('no red px under the iris: every crimson row is part of an eye run ≥ 4 px wide, on every frame (no bloodshot row)', () => {
    const eyeRamp = new Set(['fx_red', 'ink', 'cloth_cream']);
    for (const [name, f] of allFrames()) {
      const p = pixels(name, f);
      for (const [x, y] of rampPx(name, f, 'fx_red')) {
        let lo = x;
        let hi = x;
        while (eyeRamp.has(p.at(lo - 1, y)?.[0] ?? '')) lo--;
        while (eyeRamp.has(p.at(hi + 1, y)?.[0] ?? '')) hi++;
        expect(hi - lo + 1, `${name}/${String(f)} (${String(x)}, ${String(y)})`).toBeGreaterThanOrEqual(4);
      }
    }
  });
  it('no glow: crimson stays at fx_red ≤ 3, and the lower highlight is a single fx_red-3 px in the bottom iris row', () => {
    for (const [name, f] of allFrames()) {
      const p = pixels(name, f);
      for (const [x, y] of rampPx(name, f, 'fx_red'))
        expect(p.at(x, y)?.[1], `${name}/${String(f)} (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(3);
    }
    const p = pixels('idle_a', 0);
    const red = rampPx('idle_a', 0, 'fx_red');
    for (const side of [(x: number): boolean => x < 24, (x: number): boolean => x >= 24]) {
      const eye = red.filter(([x]) => side(x));
      const bottom = Math.max(...eye.map(([, y]) => y));
      const row = eye.filter(([, y]) => y === bottom);
      expect(row.length).toBe(4);
      expect(row.filter(([x, y]) => p.at(x, y)?.[1] === 3)).toHaveLength(1);
    }
  });
  it('neutral: a closed ink mouth line with a symmetric pair of 1-px cream fangs under it, skin between them', () => {
    expect(VAMPIRE.face.expressions.neutral.mouth).toBe('fangs');
    const p = pixels('idle_a', 0);
    const [fx, fy] = renderer.joints(anim('idle_a'), 0).face;
    const y = Math.round(fy) + 11;
    const x = Math.round(fx) + 8;
    expect(p.at(x, y)?.[0]).toBe('cloth_cream');
    expect(p.at(x + 3, y)?.[0]).toBe('cloth_cream');
    expect(p.at(x + 1, y)?.[0]).toBe('skin');
    expect(p.at(x + 2, y)?.[0]).toBe('skin');
    expect(p.at(x, y + 1)?.[0], 'fangs are 1 px long').toBe('skin');
    for (let k = 0; k < 4; k++) expect(p.at(x + k, y - 1)?.[0], `mouth px ${String(k)}`).toBe('ink');
    // The axis sits between the fangs (frame centre 24 at rest).
    expect(x + 1.5).toBe(23.5);
  });
});

describe('widow’s peak and open forehead (owner D-23)', () => {
  /** Row of the first skin px from the top per column (Infinity = no skin). */
  const firstSkin = (m: Mask, c: number): number => {
    const r = m.findIndex((row) => slotOf(row.charAt(c)) === 'skin');
    return r < 0 ? Infinity : r;
  };
  it.each([
    ['front', HEAD, 14, 7, 22],
    ['q34', HEAD_Q34, 16, 7, 24],
  ] as const)(
    '%s: the hairline dips to a 2-px V on the face axis, rising monotonically to both temples',
    (_, m, tip, lo, hi) => {
      const t = (c: number): number => firstSkin(m, c);
      expect(t(tip)).toBe(t(tip + 1));
      expect(slotOf(m[t(tip) - 1]?.charAt(tip) ?? '')).toBe('hair');
      for (let c = lo; c < tip; c++) expect(t(c), `col ${String(c)}`).toBeLessThanOrEqual(t(c + 1));
      for (let c = tip + 1; c < hi; c++) expect(t(c), `col ${String(c)}`).toBeGreaterThanOrEqual(t(c + 1));
      expect(t(tip) - t(lo + 1), 'V depth (left)').toBeGreaterThanOrEqual(3);
      expect(t(tip + 1) - t(hi - 1), 'V depth (right)').toBeGreaterThanOrEqual(3);
    },
  );
  it('front: ≥ 3 skin rows of open forehead at each temple above the brows; no forelock px below the V tip', () => {
    const faceRow = 12;
    expect(faceRow - firstSkin(HEAD, 8)).toBeGreaterThanOrEqual(3);
    expect(faceRow - firstSkin(HEAD, 21)).toBeGreaterThanOrEqual(3);
    const tip = firstSkin(HEAD, 14);
    for (let r = tip; r < faceRow + 3; r++) {
      const row = HEAD[r] ?? '';
      const hair = row.split('').flatMap((ch, x) => (slotOf(ch) === 'hair' && x >= 6 && x <= 23 ? [x] : []));
      expect(hair, `row ${String(r)}`).toEqual([]);
    }
  });
  it('the rendered rest frame keeps the V: hair on the axis over forehead skin, skin at both temples', () => {
    const p = pixels('idle_a', 0);
    const [hx, hy] = renderer.joints(anim('idle_a'), 0).head;
    const ox = Math.round(hx) - 15;
    const oy = Math.round(hy) - 14;
    const tip = firstSkin(HEAD, 14);
    for (const c of [14, 15]) {
      expect(p.at(ox + c, oy + tip - 1)?.[0], `tip col ${String(c)}`).toBe('hair_black');
      expect(p.at(ox + c, oy + tip)?.[0], `forehead col ${String(c)}`).toBe('skin');
    }
    expect(p.at(ox + 8, oy + firstSkin(HEAD, 8))?.[0]).toBe('skin');
    expect(p.at(ox + 21, oy + firstSkin(HEAD, 21))?.[0]).toBe('skin');
  });
});

describe('short slicked hair, no bob (art-director round 1, note 1)', () => {
  const hairRows = (m: Mask): number[] =>
    m.flatMap((row, r) => (row.split('').some((c) => slotOf(c) === 'hair') ? [r] : []));
  /** Head-mask row of the open eye's bottom (face anchor row 12 + part offset + part height − 1). */
  const eyeBottom = (open: { mask: Mask; at: readonly [number, number] } | undefined): number =>
    12 + (open?.at[1] ?? 0) + (open?.mask.length ?? 0) - 1;
  it('suppresses the procedural back-hair mass in both views (the head mask carries the whole contour)', () => {
    expect(VAMPIRE.masks.hairBack?.mask).toEqual([]);
    expect(Q34_VIEW.masks.hairBack?.mask).toEqual([]);
  });
  it('front: the side mass beside each cheek ends at the sideburn tip on the eye-bottom row', () => {
    expect(Math.max(...hairRows(HEAD))).toBe(eyeBottom(VAMPIRE.face.eyes.open));
  });
  it('q34: the back contour tapers in 1 px per row from the ear row and ends in a 1-px nape flick at jaw − 1', () => {
    const ear = 12 + (Q34_VIEW.face.eyes.open?.at[1] ?? 0) - 1;
    const left = (r: number): number => (HEAD_Q34[r] ?? '').search(/[^.]/);
    const last = Math.max(...hairRows(HEAD_Q34));
    const firstSkinRow = HEAD_Q34.findIndex((row, r) => r > ear && slotOf(row.charAt(left(r))) === 'skin');
    for (let r = ear + 1; r < last; r++) {
      const step = left(r) - left(r - 1);
      expect(step, `row ${String(r)}`).toBeGreaterThanOrEqual(0);
      expect(step, `row ${String(r)}`).toBeLessThanOrEqual(1);
    }
    expect(left(ear + 2) - left(ear), 'tapers from the ear row').toBe(2);
    // The flick: the last hair row steps 1 px back out, on the row above the jaw's first all-skin row.
    expect(left(last)).toBe(left(last - 1) - 1);
    expect(firstSkinRow).toBe(last + 1);
  });
});

describe('fan collar bounds (R-V2, vampire.md §7)', () => {
  it('fits COLLAR_MAX and the whole pack validates (tips inside x 11–37 and under the eyes on every frame)', () => {
    expect(COLLAR.length).toBeLessThanOrEqual(COLLAR_MAX.h);
    expect(Math.max(...COLLAR.map((r) => r.length))).toBeLessThanOrEqual(COLLAR_MAX.w);
    expect(() => {
      validateBody(VAMPIRE, VAMPIRE_ANIMS, 56);
    }).not.toThrow();
  });
  // Round 2 lowered the eye by 1 row (no red row under the iris), so the up limit is now 2 rows; the collar keeps its
  // round-1 height (higher tips reach eye level on the head bob).
  it('fails R-V2 when the tips move 2 rows up or 1 px out (the collar sits at the limit the owner asked for)', () => {
    const neck = VAMPIRE.masks.neckAcc;
    if (!neck) throw new Error('no collar');
    const moved = (dx: number, dy: number, w: number): Body => ({
      ...VAMPIRE,
      masks: {
        ...VAMPIRE.masks,
        neckAcc: { mask: neck.mask.map((r) => r.padEnd(w, '.')), at: [neck.at[0] + dx, neck.at[1] + dy] },
      },
    });
    expect(() => {
      validateBody(moved(0, -2, 25), VAMPIRE_ANIMS, 56);
    }).toThrow(/not under the eyes/);
    expect(() => {
      validateBody(moved(-1, 0, 27), VAMPIRE_ANIMS, 56);
    }).toThrow(/leave x 11\.\.37/);
  });
  it('shows the 2-px gold inner face on both front wings at rest', () => {
    const gold = rampPx('idle_a', 0, 'cloth_ochre').filter(([, y]) => y <= 36);
    expect(gold.filter(([x]) => x < 24).length).toBeGreaterThanOrEqual(6);
    expect(gold.filter(([x]) => x > 24).length).toBeGreaterThanOrEqual(6);
  });
});

describe('gold stays inside the costume (vampire.md §6 p. 5: no edge trim, no chains)', () => {
  it('no gold px on the silhouette edge, no straight gold run over 4 px, gold ≤ 8 % of the figure', () => {
    for (const [name, f] of allFrames()) {
      const p = pixels(name, f);
      const isGold = (x: number, y: number): boolean => p.at(x, y)?.[0] === 'cloth_ochre';
      let figure = 0;
      let gold = 0;
      for (let y = 0; y < p.h; y++) {
        for (let x = 0; x < p.w; x++) {
          if (!p.at(x, y)) continue;
          figure++;
          if (!isGold(x, y)) continue;
          gold++;
          const edge = [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ].some(([dx, dy]) => !p.at(x + (dx ?? 0), y + (dy ?? 0)));
          expect(edge, `${name}/${String(f)} gold edge px (${String(x)}, ${String(y)})`).toBe(false);
          let run = 1;
          while (isGold(x + run, y)) run++;
          expect(run, `${name}/${String(f)} row run at (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(4);
          run = 1;
          while (isGold(x, y + run)) run++;
          expect(run, `${name}/${String(f)} column run at (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(4);
        }
      }
      expect(gold / figure, `${name}/${String(f)}`).toBeLessThanOrEqual(0.08);
    }
  });
});

describe('face (normal chibi, ART-BIBLE §11.2–11.3)', () => {
  it('uses the normal face and blushes only on happy and petted', () => {
    expect(VAMPIRE.face.style).toBeUndefined();
    for (const [id, e] of Object.entries(VAMPIRE.face.expressions)) {
      expect(e.cheeks !== 'none', id).toBe(id === 'happy' || id === 'petted');
    }
    for (const [id, e] of Object.entries(Q34_VIEW.face.expressions)) expect(e.cheeks, `q34 ${id}`).toBe('none');
  });
  it('neutral raises one brow (the screen-right one sits 2 rows higher, arched at its centre)', () => {
    const id = VAMPIRE.face.expressions.neutral.brows ?? '';
    const brows = VAMPIRE.face.brows?.[id];
    if (!brows) throw new Error('no neutral brows');
    const topOf = (lo: number, hi: number): number =>
      brows.mask.findIndex((row) => row.slice(lo, hi).includes('x') || row.slice(lo, hi).includes('X'));
    expect(topOf(0, 10)).toBe(topOf(10, 20) + 2);
    // The arch: the right brow's top row is its 2 centre px, both ends 1 row lower.
    const right = brows.mask.map((row) => row.slice(10, 20));
    const top = right[topOf(10, 20)] ?? '';
    const next = right[topOf(10, 20) + 1] ?? '';
    expect(top.indexOf('x')).toBe(next.indexOf('x') + 1);
    expect(top.lastIndexOf('x')).toBe(next.lastIndexOf('x') - 1);
  });
  it('petted: a skin row separates the blush from the eye', () => {
    for (let f = 0; f < anim('petted').frames.length; f++) {
      const p = pixels('petted', f);
      const rose = rampPx('petted', f, 'cloth_rose');
      expect(rose.length, `petted/${String(f)}`).toBeGreaterThan(0);
      for (const [x, y] of rose) {
        for (let dx = -1; dx <= 1; dx++) {
          const above = p.at(x + dx, y - 1)?.[0];
          expect(
            above === 'fx_red' || above === 'ink' || above === 'cloth_cream',
            `petted/${String(f)} (${String(x)}, ${String(y)})`,
          ).toBe(false);
        }
      }
    }
  });
});

describe('q34 owner rules (RIG.md: monotonic contour, no cheek bump, head never ahead, steady head)', () => {
  const skinCols = (row: string): number[] => row.split('').flatMap((c, x) => (slotOf(c) === 'skin' ? [x] : []));
  /** q34 face anchor row 12 + the open-eye part offset (its first row is the lash). */
  const LASH_ROW = 12 + (Q34_VIEW.face.eyes.open?.at[1] ?? 0);

  it('tapers the facing-side contour monotonically from the lash row: never out, in ≤ 1 px per row, to a chin point', () => {
    const rights = HEAD_Q34.slice(LASH_ROW).map((r) => Math.max(...skinCols(r)));
    for (let k = 1; k < rights.length; k++) {
      const step = (rights[k - 1] ?? 0) - (rights[k] ?? 0);
      expect(step, `row ${String(LASH_ROW + k)}`).toBeGreaterThanOrEqual(0);
      expect(step, `row ${String(LASH_ROW + k)}`).toBeLessThanOrEqual(1);
    }
    const last = skinCols(HEAD_Q34[HEAD_Q34.length - 1] ?? '');
    expect(last).toHaveLength(1);
    // The chin point sits on the facing side: right of the q34 face centre (anchor col 7 + half the 20-px eye band).
    expect(last[0]).toBeGreaterThan(7 + 10);
  });
  it('keeps the q34 skin no wider than the front skin', () => {
    const width = (mask: Mask): number =>
      Math.max(
        ...mask
          .map(skinCols)
          .filter((c) => c.length > 0)
          .map((c) => Math.max(...c) - Math.min(...c) + 1),
      );
    expect(width(HEAD_Q34)).toBeLessThanOrEqual(width(HEAD));
  });
  it('q34 frames (walk, turn): the head never sits ahead of the torso and stays steady against the hip', () => {
    for (const name of ['walk', 'turn']) {
      const a = anim(name);
      const headDx = new Set<number>();
      a.frames.forEach((_, f) => {
        if (bodyViewOf(a, f) !== 'q34') return;
        const j = renderer.joints(a, f);
        headDx.add(Math.round(j.head[0] - j.hip[0]));
        const { image, labels } = renderer.renderLabeled(a, f, ctx);
        const ext = (y0: number, y1: number, noArms: boolean): [number, number] => {
          let lo = Infinity;
          let hi = -Infinity;
          for (let y = y0; y <= y1; y++) {
            for (let x = 0; x < image.width; x++) {
              const i = (y * image.width + x) * 4;
              if (!image.data[i + 3]) continue;
              const l = labels.data[i];
              if (noArms && l !== ARM_LABEL.none && l !== ARM_LABEL.torso && l !== ARM_LABEL.trim) continue;
              lo = Math.min(lo, x);
              hi = Math.max(hi, x);
            }
          }
          return [lo, hi];
        };
        const head = ext(Math.round(j.head[1]) - 6, Math.round(j.head[1]) + 10, false);
        const torso = ext(Math.round(j.hip[1]) - 9, Math.round(j.hip[1]) - 1, true);
        expect(head[1] - torso[1], `${name}/${String(f)}`).toBeLessThanOrEqual(torso[0] - head[0] + 4);
      });
      expect(headDx.size, name).toBeLessThanOrEqual(1);
    }
    const dx = (name: string, f: number): number => {
      const j = renderer.joints(anim(name), f);
      return Math.round(j.head[0] - j.hip[0]);
    };
    expect(dx('turn', 1)).toBe(dx('walk', 0));
  });

  // Owner MA-33 (2026-11-27): «something glitters on his cheeks when he walks». The fan collar's tips sit under the
  // jaw and the walk bobs the head against the body, so without `jawOverNeckAcc` the jaw outline px swapped for the
  // collar's lit rim / gold tip frame to frame.
  describe('walk cheeks (Body.jawOverNeckAcc)', () => {
    /** Head-aligned diff of the unlabelled px (head, hair, face, jaw outline) above the neck row, per walk pair. */
    const cheekDiffs = (r: ReturnType<typeof createRigRenderer>): { collar: number; tone: [number, number][] } => {
      const walk = anim('walk');
      const n = walk.frames.length;
      const frames = walk.frames.map((_, f) => ({ ...r.renderLabeled(walk, f, ctx), j: r.joints(walk, f) }));
      let collar = 0;
      const tone: [number, number][] = [];
      for (let f = 0; f < n; f++) {
        const a = frames[f];
        const b = frames[(f + 1) % n];
        if (!a || !b) throw new Error(`walk/${String(f)}`);
        const dx = Math.round(b.j.head[0]) - Math.round(a.j.head[0]);
        const dy = Math.round(b.j.head[1]) - Math.round(a.j.head[1]);
        const w = a.image.width;
        for (let y = 0; y < Math.round(a.j.neck[1]); y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            if (a.labels.data[i + 3] || !a.image.data[i + 3]) continue;
            const [bx, by] = [x + dx, y + dy];
            if (bx < 0 || by < 0 || bx >= w || by >= a.image.height) continue;
            const k = (by * w + bx) * 4;
            if (b.labels.data[k] === ARM_LABEL.trim) collar++;
            else if (!b.labels.data[k + 3] && rgbAt(a.image.data, i / 4) !== rgbAt(b.image.data, k / 4))
              tone.push([rgbAt(a.image.data, i / 4), rgbAt(b.image.data, k / 4)]);
          }
        }
      }
      return { collar, tone };
    };
    it('keeps the face and jaw contour moving with the head: no collar px takes a cheek px, ≤ 1 skin step per pair', () => {
      const { collar, tone } = cheekDiffs(renderer);
      expect(collar).toBe(0);
      const skin = ramp('skin');
      // The chin's bottom px sits on the shirt and takes 1 AA step on the 2 head-dip pairs (dim, not a glint).
      expect(tone.length).toBeLessThanOrEqual(2);
      for (const [a, b] of tone) {
        expect(skin.indexOf(a), a.toString(16)).toBeGreaterThanOrEqual(0);
        expect(Math.abs(skin.indexOf(a) - skin.indexOf(b)), b.toString(16)).toBeLessThanOrEqual(1);
      }
    });
    it('is the opt-in that does it (off: the collar rim / gold swaps into the jaw outline)', () => {
      const { jawOverNeckAcc, ...off } = VAMPIRE;
      expect(jawOverNeckAcc).toBe(true);
      expect(cheekDiffs(createRigRenderer(off)).collar).toBeGreaterThan(0);
    });
  });

  // Owner MA-33 (2026-11-27): «a white stripe on the edge of his face when he walks». Rim light lifts the facing-side
  // cheek edge (the px inside the jaw outline) by 2 steps, so skin 4 became a skin-6 column from the temple to the eye
  // bottom. Art-director fallback (owner approved): the column takes skin 5, skin 6 stays only on the 2 cheekbone px
  // (the bottom 2 iris rows).
  it('keeps skin 6 on the facing cheek edge to ≤ 2 px at cheekbone height (the bottom 2 eye rows), on every frame', () => {
    const skin = ramp('skin');
    const s6 = skin[6];
    const red = ramp('fx_red');
    const bad: string[] = [];
    for (const [name, f] of allFrames()) {
      const { image, labels } = renderer.renderLabeled(anim(name), f, ctx);
      const j = renderer.joints(anim(name), f);
      const w = image.width;
      const hx = Math.round(j.head[0]);
      const neck = Math.round(j.neck[1]);
      const head = (x: number, y: number): number | undefined => {
        const i = y * w + x;
        return image.data[i * 4 + 3] && !labels.data[i * 4 + 3] ? rgbAt(image.data, i) : undefined;
      };
      const eyeRows: number[] = [];
      for (let y = 0; y < neck; y++)
        for (let x = 0; x < w; x++) {
          const c = head(x, y);
          if (c !== undefined && red.includes(c)) {
            eyeRows.push(y);
            break;
          }
        }
      const cheekbone = eyeRows.slice(-2);
      let count = 0;
      for (let y = 0; y < neck; y++) {
        let edge = -1;
        for (let x = w - 1; x > hx; x--) {
          const c = head(x, y);
          if (c !== undefined && skin.includes(c)) {
            edge = x;
            break;
          }
        }
        // The rightmost head skin px is the jaw / cheek outline; the cheek edge is the px inside it.
        if (edge < 0 || head(edge - 1, y) !== s6) continue;
        count++;
        if (!cheekbone.includes(y)) bad.push(`${name}/${String(f)} row ${String(y)}`);
      }
      if (count > 2) bad.push(`${name}/${String(f)}: ${String(count)} skin-6 cheek-edge px`);
    }
    expect(bad).toEqual([]);
  });

  describe('cloak_hide (M1-32, his startle)', () => {
    const CLOAK_HIDE = anim('cloak_hide');
    const frames = CLOAK_HIDE.frames.map((_, f) => f);

    it('plays once, 9 frames at 10 fps, facing front, within the startle hold (the core shows it that long)', () => {
      const m = manifestSchema.parse(buildPack(createVampirePack(), ctx).manifest);
      const a = m.animations['cloak_hide'];
      expect(a).toMatchObject({ frames: 9, fps: 10, loop: false });
      expect(facingOf(a ?? {})).toBe('front');
      // FX anchor per frame (M1-16): over the head, 1 px higher while it peeks (5–6), lower on the squash (0).
      expect(a?.fx?.map((p) => p.y)).toEqual([15, 13, 13, 13, 13, 12, 12, 13, 13]);
      expect((9 * 1000) / 10).toBeLessThanOrEqual(CURSOR_REACTIONS.startle.holdMs);
    });

    it('keeps the feet planted: the sole row (cols 16–31) matches the rest frame on every frame, never covered', () => {
      const rest = pixels('idle_a', 0);
      const row = (p: ReturnType<typeof pixels>, y: number): string =>
        Array.from({ length: 16 }, (_, k) => p.at(16 + k, y)?.join(':') ?? '.').join(',');
      for (const f of frames) {
        const p = pixels('cloak_hide', f);
        expect(row(p, 55), `cloak_hide/${String(f)}`).toBe(row(rest, 55));
      }
    });

    it('hides the mouth and fangs behind the raised sheet and shows both crimson eyes over it (frames 3–6)', () => {
      for (const f of [3, 4, 5, 6]) {
        const p = pixels('cloak_hide', f);
        const red: number[] = [];
        const mouth: string[] = [];
        for (let y = 0; y < p.h; y++) {
          for (let x = 0; x < p.w; x++) {
            const r = p.at(x, y)?.[0];
            if (r === 'fx_red') red.push(x);
            if (y >= 29 && x >= 17 && x <= 30 && (r === 'ink' || r === 'cloth_cream' || r === 'skin')) {
              mouth.push(`${r} ${String(x)},${String(y)}`);
            }
          }
        }
        expect(red.some((x) => x < 24) && red.some((x) => x >= 24), `cloak_hide/${String(f)} eyes`).toBe(true);
        expect(mouth, `cloak_hide/${String(f)}`).toEqual([]);
      }
    });

    it('startle eyes widen in place: crimson in the same columns and bottom row as the rest eyes (owner, M1-32)', () => {
      const red = (name: string, f: number): [number, number][] => rampPx(name, f, 'fx_red');
      const cols = (px: [number, number][]): number[] => [...new Set(px.map(([x]) => x))].sort((a, b) => a - b);
      const bottom = (px: [number, number][]): number => Math.max(...px.map(([, y]) => y));
      const rest = red('idle_a', 0);
      for (const f of [1, 2, 3, 4]) {
        const px = red('cloak_hide', f);
        expect(cols(px), `cloak_hide/${String(f)}`).toEqual(cols(rest));
        expect(bottom(px), `cloak_hide/${String(f)}`).toBe(bottom(rest));
      }
    });

    it('shows the face again with the sheet lowered, and ends on the plain rest silhouette (frame 8 = idle_a/0)', () => {
      const ink = (f: number): number => rampPx('cloak_hide', f, 'ink').filter(([, y]) => y >= 29).length;
      expect(ink(7)).toBeGreaterThan(0);
      const last = renderer.renderLabeled(CLOAK_HIDE, 8, ctx).image.data;
      const rest = renderer.renderLabeled(anim('idle_a'), 0, ctx).image.data;
      expect(Buffer.from(last).equals(Buffer.from(rest))).toBe(true);
    });
  });
});
