// pixmates.vampire signature `cloak_hide` (M1-32, plan Q3; docs/art/vampire.md §5 «cloak-hide»): his startle. He
// whips the cloak's near edge up over his lower face and peeks over it, then lowers it with composure. 9 @ 10, once:
//   0 anticipation (squash, surprised eyes, the near hand dips for the edge)
//   1–2 sweep: the near hand carries the edge up across the body; the sheet's free hem lags low and trails out
//   3 overshoot: the edge 1 row high, right under the eyes (never across them); the hem corner whipped 3 rows up
//   4 hold over the nose (wide eyes, brows up), the corner falling; 5–6 peek: the head rises 1 px behind the still
//     cloak, the eyes glance right, then back to the composed raised brow; the corner settled
//   7 lower to the chest (composed face, head back down), the hem corner still up; 8 settle, cloak back behind him.
// The raised sheet is a prop mask per frame (`Body.frameProps`), drawn by code from an authored outline per frame (a
// polygon in frame px): a lit roll along the top edge (the forearm under the cloth), folds radiating from the
// gripping hand, a lit near edge, a shaded far edge and hem, and the gold turned-back hem corner inset 1 px (never on
// the silhouette edge). Feet stay planted (`legs: 'stand'`, root 0 on every prop frame).
import type { Mask } from '../../lib/mask.ts';
import { frame, o } from '../../rig/anims/kit.ts';
import type { FrameProp, PlacedMask, RigAnim } from '../../rig/types.ts';

type Pt = readonly [number, number];

/** One raised-sheet frame in frame px (48 × 56, rest root at `ROOT`). */
export interface Sheet {
  /** Outline (px corners, clockwise from the gripping hand): a px is cloth when its centre lies inside. */
  readonly outline: readonly Pt[];
  /** Top-left of the gripping hand (3 × 3 mitten over the edge); the cuff sits right of it. */
  readonly hand: Pt;
  /** Fold lines (shadow with a lit px on the left), from near the hand toward the hem. */
  readonly folds: readonly (readonly [Pt, Pt])[];
  /** Bottom-left px of the turned-back gold corner (a 2-px-wide triangle `h` rows high). */
  readonly corner: Pt;
  readonly cornerH: number;
}

/** The root joint at rest (frame px); the masks are placed from it. */
const ROOT: Pt = [24, 54];

/** Even-odd test of the px centre against the outline. */
const inside = (poly: readonly Pt[], x: number, y: number): boolean => {
  const [px, py] = [x + 0.5, y + 0.5];
  let odd = false;
  for (let k = 0, m = poly.length - 1; k < poly.length; m = k++) {
    const a = poly[k];
    const b = poly[m];
    if (!a || !b) continue;
    if (a[1] > py !== b[1] > py && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) odd = !odd;
  }
  return odd;
};

/** Bresenham px of a line. */
const line = ([x0, y0]: Pt, [x1, y1]: Pt): Pt[] => {
  const out: Pt[] = [];
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  let [x, y] = [x0, y0];
  for (;;) {
    out.push([x, y]);
    if (x === x1 && y === y1) return out;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
};

/**
 * Gripping fist (skin, lit top-left, knuckles over the edge, darker underside), its cream cuff (1 px, as `kote`) and
 * 1 px of the cloth roll pinched up over the knuckles.
 */
const HAND: Mask = ['.eED', 'eSSp', 'zssp'];

/** Share of the top edge (from the near side) that takes the roll highlight (4); the rest is 3. */
const LIT_SHARE = 0.55;

/**
 * The sheet as a mask (slot letters: dress = midnight, horn = the gold lining, skin, apron = cream cuff) placed from
 * the root joint. Tones: midnight 2 body; per column the top roll lit 4 (near side) / 3 over 3, a 1-row shadow 1
 * under it; the near (left) edge 3, the far edge and the hem 1; folds 1 with a lit 3 px on their left.
 */
export function sheetMask(s: Sheet): PlacedMask {
  const xs = s.outline.map((p) => p[0]);
  const ys = s.outline.map((p) => p[1]);
  const [x0, x1] = [Math.min(...xs, s.hand[0]), Math.max(...xs) - 1];
  const [y0, y1] = [Math.min(...ys, s.hand[1]), Math.max(...ys) - 1];
  const cloth = (x: number, y: number): boolean => inside(s.outline, x, y);
  const grid: string[][] = Array.from({ length: y1 - y0 + 1 }, () => Array.from({ length: x1 - x0 + 1 }, () => '.'));
  const set = (x: number, y: number, ch: string): void => {
    const row = grid[y - y0];
    if (row && x >= x0 && x <= x1) row[x - x0] = ch;
  };
  const get = (x: number, y: number): string => grid[y - y0]?.[x - x0] ?? '.';
  const litEnd = x0 + Math.round((x1 - x0) * LIT_SHARE);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (!cloth(x, y)) continue;
      // Cloth px straight above (0 = the top edge, capped at 3): the roll is 2 rows, then a 1-row shadow.
      const above = [1, 2, 3].findIndex((d) => !cloth(x, y - d));
      const fromTop = above === -1 ? 3 : above;
      const ch =
        fromTop === 0
          ? x <= litEnd
            ? 'w'
            : 'D'
          : !cloth(x, y + 1)
            ? 'v'
            : !cloth(x - 1, y)
              ? 'D'
              : !cloth(x + 1, y)
                ? 'v'
                : fromTop === 1
                  ? 'D'
                  : fromTop === 2
                    ? 'v'
                    : 'd';
      set(x, y, ch);
    }
  }
  for (const [a, b] of s.folds) {
    for (const [x, y] of line(a, b)) {
      if (get(x, y) !== 'd') continue;
      set(x, y, 'v');
      if (get(x - 1, y) === 'd') set(x - 1, y, 'D');
    }
  }
  const [cx, cy] = s.corner;
  for (let r = 0; r < s.cornerH; r++) {
    // A triangle on the hem: 2 px wide at the bottom (lit outer, darker inner), 1 px at its top.
    set(cx, cy - r, 'O');
    if (r < s.cornerH - 1) set(cx + 1, cy - r, r === 0 ? 'o' : 'O');
  }
  HAND.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) if (row.charAt(c) !== '.') set(s.hand[0] + c, s.hand[1] + r, row.charAt(c));
  });
  return { mask: grid.map((r) => r.join('').replace(/\.+$/, '')), at: [x0 - ROOT[0], y0 - ROOT[1]] };
}

/** Sweep low: the hand at the chest carries the edge up, the free hem trails low and out to the left. */
export const SWEEP_LOW: Sheet = {
  outline: [
    [12, 37],
    [22, 38],
    [30, 40],
    [36, 42],
    [39, 45],
    [40, 53],
    [26, 53],
    [16, 53],
    [9, 52],
    [10, 43],
  ],
  hand: [9, 38],
  folds: [
    [
      [15, 42],
      [17, 51],
    ],
    [
      [19, 42],
      [26, 52],
    ],
  ],
  corner: [11, 50],
  cornerH: 2,
};
/** Sweep high: the edge reaches the chin; the hem still lags low and out (overlap). */
export const SWEEP_HIGH: Sheet = {
  outline: [
    [12, 30],
    [26, 31],
    [34, 32],
    [38, 35],
    [40, 42],
    [40, 53],
    [27, 53],
    [17, 52],
    [9, 51],
    [10, 38],
  ],
  hand: [9, 30],
  folds: [
    [
      [14, 34],
      [17, 47],
    ],
    [
      [17, 34],
      [22, 42],
    ],
    [
      [21, 34],
      [30, 49],
    ],
  ],
  corner: [11, 49],
  cornerH: 3,
};
/**
 * Hold over the nose with the hem corner at `lift` rows over its rest (follow-through: 3 on the overshoot, 1 as it
 * falls, 0 settled). The top edge runs flat from the fist over the mouth, then dips 1–3 rows to the far shoulder; the
 * far side bulges 1 px at the elbow (the arm under the cloth) and the hem steps down to the far side in a 1-px wave.
 * `top` 28 (overshoot) or 29 (hold): always ≥ 1 skin row under the iris, never across an eye.
 */
const held = (top: number, lift: number): Sheet => ({
  outline: [
    [12, top],
    [30, top],
    [34, top + 1],
    [37, top + 3],
    [40, 38],
    [41, 42],
    [40, 46],
    [40, 53],
    [35, 53],
    [32, 52],
    [27, 53],
    [20, 52],
    [13, 49 - lift],
    [10, 47 - lift],
    [10, 35],
  ],
  hand: [9, top],
  // Three folds fan out from the fist: long, short, long, each stopping 2–3 px over the hem.
  folds: [
    [
      [14, top + 4],
      [17, 44 - lift],
    ],
    [
      [17, top + 4],
      [22, 41],
    ],
    [
      [21, top + 4],
      [30, 49],
    ],
  ],
  corner: [11, 45 - lift],
  cornerH: lift >= 3 ? 4 : 3,
});
/** Overshoot: the edge 1 row over the hold, right under the eyes; the hem corner whipped 3 rows up. */
export const OVER: Sheet = held(28, 3);
/** Hold: the corner falls halfway (f4), then settles (f5–f6). */
export const HOLD_FALLING: Sheet = held(29, 1);
export const HOLD: Sheet = held(29, 0);
/** Lowering to the chest: the edge sags to the far shoulder, the hem corner still up (follow-through). */
export const LOWER: Sheet = {
  outline: [
    [12, 37],
    [22, 38],
    [32, 39],
    [37, 41],
    [40, 45],
    [40, 53],
    [35, 53],
    [32, 52],
    [27, 53],
    [20, 52],
    [13, 47],
    [10, 45],
    [10, 41],
  ],
  hand: [9, 37],
  folds: [
    [
      [15, 41],
      [18, 46],
    ],
    [
      [19, 41],
      [26, 50],
    ],
  ],
  corner: [11, 43],
  cornerH: 3,
};

const hold = sheetMask(HOLD);

/** `Body.frameProps.cloak_hide`: the raised sheet per frame (none on the anticipation and the settle). */
export const CLOAK_HIDE_PROP: FrameProp = {
  joint: 'root',
  frames: [
    null,
    sheetMask(SWEEP_LOW),
    sheetMask(SWEEP_HIGH),
    sheetMask(OVER),
    sheetMask(HOLD_FALLING),
    hold,
    hold,
    sheetMask(LOWER),
    null,
  ],
};

/** Under the sheet both arms rest on the chest (hidden); the near one dips for the edge on the anticipation. */
const hidden = { arms: 'chest' } as const;

export const CLOAK_HIDE: RigAnim = {
  name: 'cloak_hide',
  fps: 10,
  loop: false,
  frames: [
    frame({ root: o(0, 1), squash: 1, armL: 'down', armR: 'out', face: 'startle', hem: { flare: 1 } }),
    frame({ ...hidden, face: 'startle', impulse: { x: -1, y: -1 } }),
    frame({ ...hidden, face: 'startle' }),
    frame({ ...hidden, face: 'startle' }),
    frame({ ...hidden, face: 'startle' }),
    frame({ ...hidden, joints: { head: o(0, -1) }, face: 'glance' }),
    frame({ ...hidden, joints: { head: o(0, -1) }, face: 'neutral' }),
    frame({ ...hidden, face: 'neutral' }),
    frame({ face: 'neutral' }),
  ],
};
