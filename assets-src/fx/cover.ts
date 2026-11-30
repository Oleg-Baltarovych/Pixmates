// Switch cover FX (D-33, ART-BIBLE §11.6; plan 2026-11-30-m1-switch-poof): a cover is not a mark. It is a body-sized
// cloud placed from the character's foot pivot (`FX_COVER_OFFSET_ART`), drawn above the character, and the switch
// swaps the two characters under its opaque frames 1–2. Authored as lobes (discs, `dx² + dy² ≤ r²`, no trigonometry)
// per frame, minus hole discs. Shaded as one mass lit from the top-left: a mid fill, a lit body only on the lobes that
// carry it (the big front lobe, the crown), a 1-px highlight arc on the upper-left rim of the lobes that carry one, the
// shade band along the silhouette's lower-right, and a 1-px shade separation only where a lobe marked `sep` overlaps
// the lobes behind it (a few, not every overlap). Selective coloured outline on the silhouette only (lighter on the
// lit upper-left side, deep violet on the shaded side; never #000); the bottom row takes the deep tone (a contact line).
import type { RampName } from '../lib/buffer.ts';

/** One disc of the cloud: centre px and radius (px inside when `dx² + dy² ≤ r²`; a half-px centre makes an even dot). */
export interface Lobe {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  /** Carries a lit body (a disc shifted toward the light): the big front lobe and the crown. */
  readonly lit: boolean;
  /** A 1-px highlight arc on its upper-left rim: all of it (`rim`), only where the rim meets the silhouette (`outer`). */
  readonly shine: 'none' | 'rim' | 'outer';
  /**
   * A 1-px shade separation where it overlaps the lobes behind it: along its whole lower-right edge (`edge`), or only a
   * short arc on its lower-right (`arc`; an interior lobe that must not read as a closed ring).
   */
  readonly sep: 'none' | 'edge' | 'arc';
}

export interface CoverFrame {
  /** Back to front: a later lobe owns the px it shares with an earlier one. */
  readonly lobes: readonly Lobe[];
  /** Discs cut out of the cloud (transparent; outlined like the outside). */
  readonly holes: readonly Lobe[];
  /** How deep (px) the shade band reaches in from the silhouette's lower-right edge. */
  readonly shadeDepth: number;
  /** `all`: the outline rings the silhouette; `lowerRight`: only its shaded side (wisps). */
  readonly outline: 'all' | 'lowerRight';
}

export interface CoverDef {
  readonly name: string;
  readonly w: number;
  readonly h: number;
  readonly fps: number;
  readonly loop: boolean;
  readonly frames: readonly CoverFrame[];
}

export type CoverTone = 'line' | 'lineLit' | 'shade' | 'mid' | 'light' | 'shine';

/** Cool grey-violet, hue-shifted: the lit tones lean cyan-white, the shade and the outline lean violet. */
export const COVER_TONES: Readonly<Record<CoverTone, readonly [RampName, number]>> = {
  line: ['hair_lilac', 1],
  lineLit: ['hair_lilac', 2],
  shade: ['hair_lilac', 3],
  mid: ['fur_snow', 3],
  light: ['fur_snow', 4],
  shine: ['fur_snow', 5],
};

type LobeRole = 'plain' | 'sep' | 'shine' | 'lit' | 'front' | 'inner';
const ROLES: Readonly<Record<LobeRole, Pick<Lobe, 'lit' | 'shine' | 'sep'>>> = {
  plain: { lit: false, shine: 'none', sep: 'none' },
  sep: { lit: false, shine: 'none', sep: 'edge' },
  shine: { lit: false, shine: 'rim', sep: 'none' },
  lit: { lit: true, shine: 'rim', sep: 'none' },
  front: { lit: true, shine: 'rim', sep: 'edge' },
  /** A lit lobe inside the mass: shade arc on its lower-right only, upper-left open into the lit fill. */
  inner: { lit: true, shine: 'outer', sep: 'arc' },
};
const lobe = (x: number, y: number, r: number, role: LobeRole = 'plain'): Lobe => ({ x, y, r, ...ROLES[role] });
/** A round puff dot: 3 × 3 at an integer centre, 2 × 2 at a half-px one. */
const dot = (x: number, y: number): Lobe => lobe(x, y, Number.isInteger(x) ? 1.5 : 0.75);

const cloud = (lobes: readonly Lobe[]): CoverFrame => ({ lobes, holes: [], shadeDepth: 1, outline: 'all' });
const clumps = (lobes: readonly Lobe[], holes: readonly Lobe[]): CoverFrame => ({
  lobes,
  holes,
  shadeDepth: 1,
  outline: 'all',
});
const wisps = (lobes: readonly Lobe[], holes: readonly Lobe[]): CoverFrame => ({
  lobes,
  holes,
  shadeDepth: 1,
  outline: 'lowerRight',
});

/** Frames 1–2 share the body of the cloud (sides, base, the big lit lobe); frame 2 lifts the lit lobe 1 px. */
const cloudBody = (lift: number): Lobe[] => [
  // Left side: two lobes out into the margin, a slight pinch between them.
  lobe(9, 13, 8),
  lobe(10, 31, 9),
  // Right side: two lobes out into the margin, offset down from the left pair, a shallow pinch between them.
  lobe(40, 21, 6),
  lobe(39, 37, 7),
  lobe(38, 29, 4.5),
  // Base: three bumps (small / big / small), the outer two spilling past the body box, shallow dips between them.
  lobe(10, 48.5, 6.5),
  lobe(12, 41, 3.5),
  lobe(41.5, 50, 5),
  lobe(26.5, 44.5, 12.5, 'sep'),
  // Interior mass behind the front lobe.
  lobe(27, 18, 6),
  lobe(28, 40, 7),
  lobe(30, 28, 9),
  // The big lit front lobe, centre-left.
  lobe(20, 30 - lift, 12, 'inner'),
];

/**
 * The cover frame matches the character frame (48 × 56, ADR 012) and sits on it: its centre px (24, 28) goes 28 art px
 * above the foot pivot (`FX_COVER_OFFSET_ART.poof`), so cover px = character frame px. Frames 1–2 hide every idle px
 * of the 8 packs (tests/unit/art/fx-cover.test.ts): wide crown, slight mid pinch, wide base.
 */
export const POOF: CoverDef = {
  name: 'poof',
  w: 48,
  h: 56,
  fps: 12,
  loop: false,
  frames: [
    // 0: the burst at chest height (≈ 24 × 26), round puff dots thrown outward.
    cloud([
      lobe(29, 30, 6),
      lobe(25, 39, 7, 'sep'),
      lobe(21, 32, 7, 'lit'),
      dot(9, 25),
      dot(40.5, 21.5),
      dot(8, 45),
      dot(42.5, 43.5),
      dot(24.5, 16.5),
    ]),
    // 1: the full cloud over the body box.
    cloud([lobe(33, 11, 8), ...cloudBody(0), lobe(19, 13, 10, 'inner')]),
    // 2: the puff: the crown rises and swells, its highlight goes up with it; the base stays.
    cloud([lobe(33, 10, 9), ...cloudBody(1), lobe(19, 12, 11, 'inner')]),
    // 3: the cloud breaks into clumps drifting out and up; merged pairs share one outline; the base sags.
    clumps(
      [
        lobe(30, 7, 5, 'shine'),
        lobe(19, 8, 7, 'front'),
        lobe(6, 32, 5),
        lobe(7, 22, 6, 'sep'),
        lobe(42, 23, 4),
        lobe(40, 34, 5, 'sep'),
        lobe(25, 52, 6),
        lobe(13, 52, 5, 'sep'),
        lobe(39, 52, 4),
        lobe(23, 30, 9, 'front'),
      ],
      [lobe(25, 27, 2), lobe(27, 29, 1.5), lobe(18, 35, 1.5)],
    ),
    // 4: wisps drifting up, off the face; two low tufts at the feet.
    wisps(
      [
        lobe(9, 6, 2),
        lobe(11, 4, 1.5),
        lobe(37, 3, 2.3),
        lobe(3, 18, 1.5),
        lobe(4, 16, 1),
        lobe(44, 14, 2),
        lobe(45, 12, 1),
        lobe(7, 53, 1.5),
        lobe(41.5, 53.5, 0.75),
      ],
      [lobe(37, 3, 0.5)],
    ),
  ],
};

export const FX_COVERS: readonly CoverDef[] = [POOF];

const inside = (l: Pick<Lobe, 'x' | 'y' | 'r'>, x: number, y: number): boolean =>
  (x - l.x) ** 2 + (y - l.y) ** 2 < l.r ** 2 + l.r;

/** The lit share of a lobe px: positive toward the upper-left (the light), in units of the radius. */
const litOf = (l: Lobe, x: number, y: number): number => (l.x - x + (l.y - y)) / l.r;

/** Lit share from which a rim px of a `shine` lobe is its highlight arc. */
const SHINE_FROM = 1;
/** An `arc` separation: px at least this share of the radius right of and below the lobe centre (≈ a 50° arc). */
const SEP_ARC_FROM = 0.35;
/** The lit body of a `lit` lobe: a disc shifted toward the light (round, not a straight split across the lobe). */
const LIGHT_SHIFT = 0.3;
const LIGHT_SIZE = 0.5;

/**
 * The tone of every px of `frame` (row-major, `def.w × def.h`), null = transparent. Pure; the only non-integer maths
 * runs on the authored constants, so the build is deterministic.
 */
export function coverTones(def: CoverDef, index: number): (CoverTone | null)[] {
  const f = def.frames[index];
  if (!f) throw new Error(`fx/${def.name}: no frame ${String(index)}`);
  const { w, h } = def;
  const owner = new Int16Array(w * h).fill(-1);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (f.holes.some((hole) => inside(hole, x, y))) continue;
      f.lobes.forEach((l, k) => {
        if (inside(l, x, y)) owner[y * w + x] = k;
      });
    }
  }
  const ownerAt = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= w || y >= h ? -1 : (owner[y * w + x] ?? -1);
  const outside = (x: number, y: number): boolean => ownerAt(x, y) < 0;
  const d = f.shadeDepth;
  const tones: (CoverTone | null)[] = new Array<CoverTone | null>(w * h).fill(null);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = ownerAt(x, y);
      if (k < 0) {
        // Outline: a transparent px next to the cloud (N4). Lit side when the cloud lies only right of or below it.
        const shaded = !outside(x - 1, y) || !outside(x, y - 1);
        const lit = !outside(x + 1, y) || !outside(x, y + 1);
        if (shaded) tones[y * w + x] = 'line';
        else if (lit && f.outline === 'all') tones[y * w + x] = 'lineLit';
        continue;
      }
      const l = f.lobes[k];
      if (!l) continue;
      if (y === h - 1) {
        tones[y * w + x] = 'line';
        continue;
      }
      // A `sep` lobe in front, left of or above this px: the 1-px separation along its lower-right edge.
      const front = (fx: number, fy: number): boolean => {
        const j = ownerAt(fx, fy);
        const s = f.lobes[j];
        if (j <= k || !s || s.sep === 'none') return false;
        return s.sep === 'edge' || (x - s.x >= SEP_ARC_FROM * s.r && y - s.y >= SEP_ARC_FROM * s.r);
      };
      if (front(x - 1, y) || front(x, y - 1)) {
        tones[y * w + x] = 'shade';
        continue;
      }
      // The shade band along the silhouette's lower-right edge (the whole mass, not each lobe: no pillow shading).
      if (outside(x + d, y + d) || outside(x, y + d + 1) || outside(x + d + 1, y)) {
        tones[y * w + x] = 'shade';
        continue;
      }
      const rim = !inside({ x: l.x, y: l.y, r: l.r - 1 }, x, y);
      let tone: CoverTone = 'mid';
      const shine =
        l.shine === 'rim' || (l.shine === 'outer' && (outside(x - 1, y) || outside(x, y - 1) || outside(x - 1, y - 1)));
      if (shine && rim && litOf(l, x, y) >= SHINE_FROM) tone = 'shine';
      else if (l.lit && inside({ x: l.x - LIGHT_SHIFT * l.r, y: l.y - LIGHT_SHIFT * l.r, r: LIGHT_SIZE * l.r }, x, y)) {
        tone = 'light';
      }
      tones[y * w + x] = tone;
    }
  }
  return tones;
}
