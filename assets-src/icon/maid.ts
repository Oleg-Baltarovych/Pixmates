// App icon art for the default character (MD-01, art-director round 1 on the head-crop icon). The 32 / 64 / 256 entries
// are the maid's idle head crop (src/shared/head-crop.ts) scaled by whole factors; point-sampling that head down to
// 16 and 24 broke the ear stems, cheeks and collar, so those two sizes are authored here as pixel masks, drawn only
// from colours of the 32-px head. Colours are addressed as (ramp, index) of the master palette, like every
// generator (tools/lib/app-icon.ts resolves them; a test checks each one appears in the built head).
import type { RampName } from '../lib/buffer.ts';

/** The character these frames draw (tools/lib/app-icon.ts pins DEFAULT_CHARACTER to it at the type level). */
export const ICON_CHARACTER = 'pixmates.maid';

/**
 * Mask legend (`.` = transparent):
 *   ear      c cream tip · q light plum · p plum · (b horn beige)
 *   hair     g mid-violet shade · h mid-violet outline · j lilac · m light lilac · o shine
 *   skin     z shade 2 · r shade 1 · s base
 *   eyes     t lid ink · w mouth ink · v / y / a amber dark → light · u catchlight
 *   collar   u cream · x cream shade · R ribbon rose · f blush (salmon)
 */
export const ICON_LEGEND: Readonly<Record<string, readonly [RampName, number]>> = {
  c: ['horn', 6],
  b: ['horn', 5],
  q: ['hair_plum', 3],
  p: ['hair_plum', 2],
  g: ['hair_lilac', 2],
  h: ['hair_lilac', 3],
  j: ['hair_lilac', 4],
  m: ['hair_lilac', 5],
  o: ['hair_lilac', 6],
  z: ['skin', 2],
  r: ['skin', 3],
  s: ['skin', 4],
  t: ['ink', 0],
  w: ['ink', 1],
  v: ['cloth_ochre', 1],
  y: ['cloth_ochre', 2],
  a: ['cloth_ochre', 3],
  u: ['cloth_cream', 5],
  x: ['cloth_cream', 4],
  f: ['cloth_rose', 4],
  R: ['cloth_rose', 2],
};

/**
 * 16 × 16: each ear one 1-px diagonal stem (cream tip, light plum, plum root on the crown), hair edges mirrored
 * (mid-violet outline + shade), 2 × 3 eyes (lid, catchlight + amber, light amber) with the catchlight in the same
 * place, one blush px per cheek on one row, a 2-px neck between the locks and no collar detail.
 */
export const ICON_16: readonly string[] = [
  '...c........c...',
  '....q......q....',
  '.....pggggp.....',
  '....gjmmjjhg....',
  '..gjoomjjjjhhg..',
  '.hgjmjjjjjjhhgh.',
  '.hgjjgjjjjgjhgh.',
  '.hgjgjrjjrjgjgh.',
  '.hgsttssssttsgh.',
  '.hgsuyssssuysgh.',
  '.hgsyassssyasgh.',
  '.hgsfssssssfsgh.',
  '.hgrssswzsssrgh.',
  '.hgjrssssssrjgh.',
  '.hgjjjgzzgjjjgh.',
  '..hjjjgssgjjjh..',
];

/**
 * 24 × 24: outlined diagonal ears (plum underside, cream core, light-plum outer edge) rooted on the crown, the angel
 * ring band, mirrored hair edges, 4 × 4 eyes, 2-px blush per cheek on one row, a 2-px neck, a cream collar with a
 * centred 2-px ribbon.
 */
export const ICON_24: readonly string[] = [
  '.qq..................qq.',
  'qcbq................qbcq',
  '.pcbq....gggggg....qbcp.',
  '..pcbq..gjmmjjhg..qbcp..',
  '...pcqgjoomjjjjhhgqcp...',
  '....pgjjmmjjjjjjhhgp....',
  '....gjmoomjmoomjmhhg....',
  '...gjmmjjjmmjjjhmhhhg...',
  '..hgjjjjgjjjjjjgjjhhgh..',
  '..hgjjjgjjjhhjjjgjhhgh..',
  '..hgjgjjgjjggjjgjhgjgh..',
  '..hgjgsrjssrrssjrsgjgh..',
  '..hgjsttttssssttttsjgh..',
  '..hgjsuvvtssssuvvtsjgh..',
  '..hgjsyttyssssyttysjgh..',
  '..hgjsaayassssaayasjgh..',
  '..hgjsffssssssssffsjgh..',
  '..hgjrssssswzsssssrjgh..',
  '..hgjjrssssssssssrjjgh..',
  '..hgjjgrssssssssrgjjgh..',
  '..hgjjjgrrsssssrrgjjgh..',
  '..hgjjjg..zzzz..gjjjgh..',
  '..hgjjg..uuzzuu..gjjgh..',
  '...hgjg.xuuRRuux.gjgh...',
];

/** The 48 entry: this 24 × 24 square of the 32-px head (face + hair, ear tips cut at the edge) at ×2. */
export const HEAD_CORE = { x: 4, y: 3, side: 24 } as const;

/**
 * Head px in these colours that touch transparency (the ears' outer outline) go one shade lighter in the icon only,
 * so the ears hold on a dark taskbar; the stage sprite and the tray icon keep the pack colours.
 */
export const EDGE_LIFT: readonly (readonly [RampName, number])[] = [
  ['hair_plum', 1],
  ['hair_plum', 2],
];
