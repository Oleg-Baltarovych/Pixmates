// Switch cover FX (D-33, ART-BIBLE §11.6; plan 2026-11-30-m1-switch-poof): a cover is not a mark. It is a body-sized
// cloud placed from the character's foot pivot (`FX_COVER_OFFSET_ART`), drawn above the character, and the switch
// swaps the two characters under its opaque frames 1–2. Authored as lobes (integer discs, `x² + y² ≤ r²`, no
// trigonometry) per frame, minus hole discs; shaded per lobe from the top-left light: a highlight arc on the upper-left
// rim of each lobe, three hue-shifted fills (cool grey-white → cool grey → violet shade), the cast shade a front lobe
// throws down-right onto the lobes behind it, and a selective coloured outline (lighter on the lit upper-left side,
// deep violet on the shaded side; never #000). The ground row of a lobe that reaches the frame bottom takes the deep
// outline tone (a contact line on the floor). Wisps (last frame) are dithered as texture only.
import type { RampName } from '../lib/buffer.ts';

/** One disc of the cloud: centre px and integer radius (px inside when `dx² + dy² ≤ r²`). */
export interface Lobe {
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

export interface CoverFrame {
  /** Back to front: a later lobe owns the px it shares with an earlier one and casts its shade on it. */
  readonly lobes: readonly Lobe[];
  /** Discs cut out of the cloud (transparent; outlined like the outside). */
  readonly holes: readonly Lobe[];
  /** Checker-thin the fill (texture for breaking wisps): px with odd `x + y` drop to the shade tone. */
  readonly dither: boolean;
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

const frame = (lobes: readonly Lobe[], holes: readonly Lobe[] = [], dither = false): CoverFrame => ({
  lobes,
  holes,
  dither,
});
const lobe = (x: number, y: number, r: number): Lobe => ({ x, y, r });
/** A speck: the smallest lobe that still reads as a dot once outlined. */
const speck = (x: number, y: number): Lobe => lobe(x, y, 1);

/**
 * The cover frame matches the character frame (48 × 56, ADR 012) and sits on it: its centre px (24, 28) goes 28 art px
 * above the foot pivot (`FX_COVER_OFFSET_ART.poof`), so cover px = character frame px. The built-in idles fill
 * x 8–42, y 4–55 (union of the 8 packs); frames 1–2 hide all of it (tests/unit/art/fx-cover.test.ts).
 */
export const POOF: CoverDef = {
  name: 'poof',
  w: 48,
  h: 56,
  fps: 12,
  loop: false,
  frames: [
    // 0: the burst at chest height, specks thrown out.
    frame([
      lobe(21, 33, 5),
      lobe(29, 31, 6),
      lobe(25, 37, 5),
      speck(13, 24),
      speck(37, 22),
      speck(12, 41),
      speck(39, 43),
      speck(26, 21),
    ]),
    // 1: the full cloud over the body box, bulging past it, a flat base on the floor.
    frame([
      lobe(11, 50, 6),
      lobe(38, 50, 7),
      lobe(23, 50, 8),
      lobe(31, 51, 6),
      lobe(7, 39, 6),
      lobe(42, 37, 6),
      lobe(7, 25, 5),
      lobe(42, 24, 5),
      lobe(10, 32, 5),
      lobe(14, 42, 9),
      lobe(34, 42, 9),
      lobe(13, 13, 9),
      lobe(36, 13, 8),
      lobe(24, 8, 7),
      lobe(18, 24, 10),
      lobe(31, 23, 10),
      lobe(24, 34, 12),
    ]),
    // 2: the puff, a little larger.
    frame([
      lobe(10, 50, 7),
      lobe(39, 50, 7),
      lobe(24, 51, 7),
      lobe(31, 51, 7),
      lobe(6, 39, 6),
      lobe(43, 37, 6),
      lobe(6, 24, 6),
      lobe(43, 23, 6),
      lobe(14, 42, 10),
      lobe(34, 42, 10),
      lobe(12, 13, 9),
      lobe(36, 12, 9),
      lobe(24, 7, 7),
      lobe(17, 24, 11),
      lobe(32, 23, 11),
      lobe(24, 34, 13),
    ]),
    // 3: the lobes part, holes open through the cloud.
    frame(
      [
        lobe(13, 49, 6),
        lobe(36, 49, 7),
        lobe(9, 35, 6),
        lobe(40, 33, 6),
        lobe(23, 41, 8),
        lobe(13, 20, 7),
        lobe(35, 17, 8),
        lobe(23, 9, 6),
        lobe(26, 27, 8),
      ],
      [lobe(24, 33, 3), lobe(19, 16, 2), lobe(31, 44, 2), lobe(28, 21, 2)],
    ),
    // 4: wisps fading out.
    frame(
      [
        lobe(10, 50, 3),
        lobe(39, 50, 3),
        lobe(6, 33, 3),
        lobe(43, 30, 3),
        lobe(12, 16, 3),
        lobe(37, 12, 3),
        lobe(23, 5, 2),
        speck(25, 44),
        speck(21, 26),
      ],
      [],
      true,
    ),
  ],
};

export const FX_COVERS: readonly CoverDef[] = [POOF];

const inside = (l: Lobe, x: number, y: number): boolean => (x - l.x) ** 2 + (y - l.y) ** 2 <= l.r ** 2;

/** The lit share of a lobe px: positive toward the upper-left (the light), in units of the radius. */
const litOf = (l: Lobe, x: number, y: number): number => (l.x - x + (l.y - y)) / l.r;

/** Lit share from which a rim px is the highlight arc; how deep (px) the arc and the shade crescent reach. */
const SHINE_FROM = 0.35;
const SHINE_DEPTH = 1.5;
/** The lit body of a lobe: a disc shifted toward the light (round, not a straight split across the lobe). */
const LIGHT_SHIFT = 0.3;
const LIGHT_SIZE = 0.62;
const SHADE_BELOW = -0.25;
const SHADE_DEPTH = 3;

/**
 * The tone of every px of `frame` (row-major, `def.w × def.h`), null = transparent. Pure and integer-only apart from
 * the per-lobe lit share, so the build is deterministic.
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
  const tones: (CoverTone | null)[] = new Array<CoverTone | null>(w * h).fill(null);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = ownerAt(x, y);
      if (k < 0) {
        // Outline: a transparent px next to the cloud (N4). Lit side when the cloud lies right of or below it.
        const right = ownerAt(x + 1, y) >= 0;
        const below = ownerAt(x, y + 1) >= 0;
        const left = ownerAt(x - 1, y) >= 0;
        const above = ownerAt(x, y - 1) >= 0;
        if (!(right || below || left || above)) continue;
        tones[y * w + x] = (right || below) && !(left || above) ? 'lineLit' : 'line';
        continue;
      }
      const l = f.lobes[k];
      if (!l) continue;
      if (y === h - 1) {
        tones[y * w + x] = 'line';
        continue;
      }
      // A front lobe above or left of this px casts its shade down-right onto this one.
      if (ownerAt(x - 1, y) > k || ownerAt(x, y - 1) > k) {
        tones[y * w + x] = 'shade';
        continue;
      }
      const lit = litOf(l, x, y);
      // How far inside its own rim the px is (px): the shine arc and the shade crescent hug the rim, so each lobe
      // reads round without a hard split across it (no pillow shading).
      const depth = l.r - Math.sqrt((x - l.x) ** 2 + (y - l.y) ** 2);
      let tone: CoverTone = 'mid';
      if (depth < SHINE_DEPTH && lit >= SHINE_FROM) tone = 'shine';
      else if (depth < SHADE_DEPTH && lit <= SHADE_BELOW) tone = 'shade';
      else if ((x - (l.x - LIGHT_SHIFT * l.r)) ** 2 + (y - (l.y - LIGHT_SHIFT * l.r)) ** 2 <= (LIGHT_SIZE * l.r) ** 2) {
        tone = 'light';
      }
      if (f.dither && tone !== 'shine' && (x + y) % 2 === 1) tone = 'shade';
      tones[y * w + x] = tone;
    }
  }
  return tones;
}
