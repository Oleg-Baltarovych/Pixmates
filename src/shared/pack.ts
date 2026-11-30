// Character pack manifest (SPEC §5.1 + plan M-ART MA-09): one zod schema for built-in packs (validated by main at
// load, dogfooding) and, from M5, imported ones. `origin` per animation = top-left of a horizontal strip of `frames`
// frames in `file` (default 0,0), so a built-in pack can keep every animation in one atlas (owner decision Q1).
// Pure: no Node, no Electron. Texture sizes are checked separately once the images are known (`checkStrips`).
import { z } from 'zod';
import { IDLE_NAMES, resolveAnim } from './anim.ts';
import { ANIM_NAME_MAX, PACK_LIMITS } from './limits.ts';

export { ANIM_NAME_MAX, IDLE_NAMES, PACK_LIMITS, resolveAnim };

/**
 * Animation names: `idle_a`, `walk`, `react:wave` style namespaces (≤ `ANIM_NAME_MAX` chars). The leading-letter
 * rule (no `_`) is what keeps `__proto__` out of the record keys.
 */
export const ANIM_NAME = /^[a-z][a-z0-9_]{0,31}(?::[a-z0-9_*]{1,32})?$/;
/** Manifest `fallbacks` keys: `*`, an animation name, or a namespace wildcard (`react:*`); shared with IPC. */
export const FALLBACK_KEY = /^(?:\*|[a-z][a-z0-9_]{0,31}(?::(?:\*|[a-z0-9_]{1,32}))?)$/;
/**
 * `app://` host names (security review M1-16): never pack ids, so no pack path can be confused with a host — the FX
 * atlas is `app://fx/sprites/fx.png` (M1-24), not `app://characters/fx/...`. Add a host here before serving it.
 */
export const RESERVED_PACK_IDS = ['renderer', 'characters', 'fx'] as const;
/**
 * A pack id without anchors, for embedding (`ATLAS_URL` in `shared/ipc.ts`): a reserved host is refused when no id
 * character follows it, so `fx` is refused and `fxa` is not, alone or inside a URL.
 */
export const PACK_ID_PATTERN = `(?!(?:${RESERVED_PACK_IDS.join('|')})(?![a-z0-9.-]))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?`;
export const PACK_ID = new RegExp(`^${PACK_ID_PATTERN}$`);
/** Sprite files live under `sprites/` with a plain name and an image extension. */
const SPRITE_FILE = /^sprites\/[a-z0-9_-]{1,64}\.(?:png|webp|gif)$/;

/** Built-in packs (rules/characters.md): `pixmates.<rosterId>`, folder = id; imports may never use the prefix. */
export const BUILTIN_PREFIX = 'pixmates.';
const ROSTER_ID = /^[a-z][a-z0-9-]{0,31}$/;

export function builtinPackId(rosterId: string): string {
  if (!ROSTER_ID.test(rosterId)) throw new Error(`bad roster id "${rosterId}"`);
  return `${BUILTIN_PREFIX}${rosterId}`;
}

export const isBuiltinPackId = (id: string): boolean =>
  id.startsWith(BUILTIN_PREFIX) && ROSTER_ID.test(id.slice(BUILTIN_PREFIX.length));

/** A roster id (`maid`) or built-in pack id (`pixmates.maid`) → the pack id; anything else → undefined. */
export function toBuiltinId(value: string): string | undefined {
  if (isBuiltinPackId(value)) return value;
  return ROSTER_ID.test(value) ? `${BUILTIN_PREFIX}${value}` : undefined;
}

/**
 * Unicode a display text may not contain (M1-23 security review): controls (Cc: NUL, TAB, CR/LF, DEL, C1), format
 * characters (Cf: bidi embeddings/overrides U+202A–202E and isolates U+2066–2069, zero-width U+200B–200D, U+FEFF) and
 * the line/paragraph separators (Zl, Zp). A name with them could reorder or hide text in the tray, logs or a prompt.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** A manifest display text (`name`, `author`): NFC-normalised, then free of `UNSAFE_TEXT`, within `textMax`. */
const displayText = () =>
  z
    .string()
    .normalize('NFC')
    .max(PACK_LIMITS.textMax)
    .refine((text) => !UNSAFE_TEXT.test(text), 'control, format or separator character');

export const unitPoint = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict();

const point = z.object({
  x: z.int().min(0).max(PACK_LIMITS.textureMax),
  y: z.int().min(0).max(PACK_LIMITS.textureMax),
});
/** A point inside a frame (`frameSize` ≤ `frameMax`); `fxAnchorProblems` checks the real frame. */
export const framePoint = z
  .object({
    x: z
      .int()
      .min(0)
      .max(PACK_LIMITS.frameMax - 1),
    y: z
      .int()
      .min(0)
      .max(PACK_LIMITS.frameMax - 1),
  })
  .strict();

/**
 * Screen direction an animation is authored for (ADR 010); `front` never mirrors, M1 mirrors `right`/`left` to travel.
 * Frame-px data (`fx`) is always in the authored facing; the stage maps it when it draws the frame mirrored.
 */
export const FACINGS = ['front', 'right', 'left'] as const;
export type Facing = (typeof FACINGS)[number];
export const facingSchema = z.enum(FACINGS);
export type FramePoint = z.infer<typeof framePoint>;

export const animationSchema = z
  .object({
    file: z.string().regex(SPRITE_FILE),
    frames: z.int().min(1).max(PACK_LIMITS.framesMax),
    fps: z.number().min(1).max(PACK_LIMITS.fpsMax),
    loop: z.boolean(),
    origin: point.strict().optional(),
    /** Pivot of this animation (e.g. `sit_edge` on the seat), overrides the pack `anchor` (SPEC §5.1). */
    anchor: unitPoint.optional(),
    /** Authored facing (SPEC §5.1, ADR 010); absent = `front`. */
    facing: facingSchema.optional(),
    /**
     * FX mark anchor (head top) per frame (plan M1-16; the stage places marks on it from M1-29). Integer frame px:
     * origin = top-left pixel of the frame, x right / y down, a point names a pixel (its centre is +0.5), in the
     * authored `facing`. Drawn mirrored, x becomes `w − 1 − x` (`mirrorFxX`, renderer/stage/facing.ts); y is kept.
     * One point per frame, inside `frameSize` — checked by the manifest refinement, which knows the frame.
     * Absent (imported packs) → M1-29 fallback: top-centre of the frame's opaque bbox.
     */
    fx: z.array(framePoint).min(1).max(PACK_LIMITS.framesMax).optional(),
  })
  .strict();

interface FrameSize {
  readonly w: number;
  readonly h: number;
}

/**
 * The fx anchor rule (M1-16), shared by the manifest and the `stage:characters` contract (M1-17): one point per frame,
 * each inside `frameSize`. Returns the problems (empty = fine).
 */
export function fxAnchorProblems(
  animations: Readonly<Record<string, { readonly frames: number; readonly fx?: readonly FramePoint[] | undefined }>>,
  frameSize: FrameSize,
): string[] {
  const problems: string[] = [];
  for (const [name, anim] of Object.entries(animations)) {
    if (!anim.fx) continue;
    if (anim.fx.length !== anim.frames) {
      problems.push(`"${name}": ${String(anim.fx.length)} fx anchors for ${String(anim.frames)} frames`);
    }
    if (anim.fx.some((p) => p.x >= frameSize.w || p.y >= frameSize.h)) {
      problems.push(`"${name}": fx anchor outside the frame`);
    }
  }
  return problems;
}

/** The facing of an animation entry, `front` when the manifest omits it. */
export const facingOf = (a: { facing?: Facing | undefined }): Facing => a.facing ?? 'front';

export const manifestSchema = z
  .object({
    id: z.string().regex(PACK_ID),
    name: displayText().min(1),
    version: z.string().min(1).max(32),
    author: displayText().optional(),
    frameSize: z
      .object({
        w: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
        h: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
      })
      .strict(),
    anchor: unitPoint,
    /** Standing-figure height (px) used for sizing; default `frameSize.h` (ADR 009 headroom). */
    scaleRef: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax).optional(),
    animations: z
      .record(z.string().regex(ANIM_NAME), animationSchema)
      .refine((a) => Object.keys(a).length <= PACK_LIMITS.animationsMax, 'too many animations'),
    fallbacks: z
      .record(z.string().regex(FALLBACK_KEY), z.string().regex(ANIM_NAME))
      .refine((f) => Object.keys(f).length <= PACK_LIMITS.fallbacksMax, 'too many fallbacks')
      .default({}),
    emotions: z.array(z.string().regex(ANIM_NAME)).max(32).optional(),
    persona: z.string().max(PACK_LIMITS.personaMax).optional(),
    /** SHA-256 per file, written by `pnpm sprites` (built-ins). */
    files: z.record(z.string().regex(SPRITE_FILE), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.scaleRef !== undefined && m.scaleRef > m.frameSize.h) {
      ctx.addIssue({ code: 'custom', message: 'scaleRef is taller than the frame' });
    }
    if (m.scaleRef !== undefined && m.scaleRef < m.frameSize.h * PACK_LIMITS.scaleRefMinRatio) {
      ctx.addIssue({ code: 'custom', message: 'scaleRef is below 3/4 of the frame height' });
    }
    if (!('walk' in m.animations)) ctx.addIssue({ code: 'custom', message: 'missing required animation "walk"' });
    if (!IDLE_NAMES.some((n) => n in m.animations)) {
      ctx.addIssue({ code: 'custom', message: 'missing required animation "idle" (or "idle_a")' });
    }
    for (const message of fxAnchorProblems(m.animations, m.frameSize)) ctx.addIssue({ code: 'custom', message });
    for (const [key, target] of Object.entries(m.fallbacks)) {
      if (resolveAnim(target, m) === undefined) {
        ctx.addIssue({ code: 'custom', message: `fallback "${key}" → "${target}" resolves to no animation` });
      }
    }
  });

export type Manifest = z.infer<typeof manifestSchema>;

/** FX marks atlas (plan M-ART MA-26): built by `pnpm sprites` into resources/fx/, served as `app://fx/` (M1-24). */
export const FX_LIMITS = {
  frameMax: 16,
  framesMax: 6,
  marksMax: 32,
  atlasMax: 512,
  /** A cover (D-33, ART-BIBLE §11.6) is sized to the body box: at most one character frame (ADR 012). */
  coverMax: { w: 48, h: 56 },
  coversMax: 4,
} as const;

export const fxFrameSizeSchema = z
  .object({ w: z.int().min(4).max(FX_LIMITS.frameMax), h: z.int().min(4).max(FX_LIMITS.frameMax) })
  .strict();

const fxName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const fxOrigin = z
  .object({ x: z.int().min(0).max(FX_LIMITS.atlasMax), y: z.int().min(0).max(FX_LIMITS.atlasMax) })
  .strict();

/** FX marks by name: strip origin, frames, playback. Shared by the FX manifest and `stage:characters` (M1-17). */
export const fxMarksSchema = z
  .record(
    fxName,
    z
      .object({
        frames: z.int().min(1).max(FX_LIMITS.framesMax),
        fps: z.number().min(1).max(PACK_LIMITS.fpsMax),
        loop: z.boolean(),
        origin: fxOrigin,
      })
      .strict(),
  )
  .refine((m) => Object.keys(m).length <= FX_LIMITS.marksMax, 'too many marks');

/**
 * FX covers by name (D-33): body-sized clouds placed from the foot pivot (`FX_COVER_OFFSET_ART`), each strip with its
 * own frame size, packed below the mark rows. Shared by the FX manifest and `stage:characters`.
 */
export const fxCoversSchema = z
  .record(
    fxName,
    z
      .object({
        frameSize: z
          .object({
            w: z.int().min(4).max(FX_LIMITS.coverMax.w),
            h: z.int().min(4).max(FX_LIMITS.coverMax.h),
          })
          .strict(),
        frames: z.int().min(1).max(FX_LIMITS.framesMax),
        fps: z.number().min(1).max(PACK_LIMITS.fpsMax),
        loop: z.boolean(),
        origin: fxOrigin,
      })
      .strict(),
  )
  .refine((m) => Object.keys(m).length <= FX_LIMITS.coversMax, 'too many covers');

type FxStrip = { readonly frames: number; readonly origin: { readonly x: number; readonly y: number } };

const stripLeaves = (strip: FxStrip, size: FrameSize, width: number, height: number): boolean =>
  strip.origin.x + strip.frames * size.w > width || strip.origin.y + size.h > height;

/** Every mark and cover strip with its frame size, by kind and name (the loader checks them against the real PNG). */
export function fxStrips(atlas: {
  readonly frameSize: FrameSize;
  readonly marks: z.infer<typeof fxMarksSchema>;
  readonly covers: z.infer<typeof fxCoversSchema>;
}): { readonly label: string; readonly strip: FxStrip; readonly size: FrameSize }[] {
  return [
    ...Object.entries(atlas.marks).map(([name, strip]) => ({ label: `mark "${name}"`, strip, size: atlas.frameSize })),
    ...Object.entries(atlas.covers).map(([name, strip]) => ({
      label: `cover "${name}"`,
      strip,
      size: strip.frameSize,
    })),
  ];
}

/** Is any strip outside a `width` × `height` image? The first one's label, else null. */
export function fxStripOutside(atlas: Parameters<typeof fxStrips>[0], width: number, height: number): string | null {
  return fxStrips(atlas).find(({ strip, size }) => stripLeaves(strip, size, width, height))?.label ?? null;
}

/** Strip check against the atlas bound, and no cover named like a mark (the loader checks the real PNG size too). */
export function fxStripProblems(atlas: Parameters<typeof fxStrips>[0]): string[] {
  const problems: string[] = [];
  for (const { label, strip, size } of fxStrips(atlas)) {
    if (stripLeaves(strip, size, FX_LIMITS.atlasMax, FX_LIMITS.atlasMax)) {
      problems.push(`fx ${label} strip leaves the ${String(FX_LIMITS.atlasMax)}² atlas`);
    }
  }
  for (const name of Object.keys(atlas.covers)) {
    if (Object.hasOwn(atlas.marks, name)) problems.push(`fx cover "${name}" shares a mark's name`);
  }
  return problems;
}

export const fxManifestSchema = z
  .object({
    version: z.string().min(1).max(32),
    frameSize: fxFrameSizeSchema,
    marks: fxMarksSchema,
    covers: fxCoversSchema,
    files: z.record(z.string().regex(SPRITE_FILE), z.string().regex(/^[0-9a-f]{64}$/)),
  })
  .strict()
  .superRefine((m, ctx) => {
    for (const message of fxStripProblems(m)) ctx.addIssue({ code: 'custom', message });
  });

export type FxManifest = z.infer<typeof fxManifestSchema>;

export interface TextureSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Every animation strip must lie inside its texture, and every texture must be ≤ `maxSide` (SPEC §5.1 4096;
 * built-ins use 2048). Returns the problems (empty = fine).
 */
export function checkStrips(
  manifest: Pick<Manifest, 'animations' | 'frameSize'>,
  textures: ReadonlyMap<string, TextureSize>,
  maxSide: number = PACK_LIMITS.textureMax,
): string[] {
  const problems: string[] = [];
  for (const [file, size] of textures) {
    if (size.width > maxSide || size.height > maxSide) {
      problems.push(`${file}: ${String(size.width)}×${String(size.height)} exceeds ${String(maxSide)} px`);
    }
  }
  for (const [name, anim] of Object.entries(manifest.animations)) {
    const size = textures.get(anim.file);
    if (!size) {
      problems.push(`${name}: texture ${anim.file} is missing`);
      continue;
    }
    const x = anim.origin?.x ?? 0;
    const y = anim.origin?.y ?? 0;
    if (x + anim.frames * manifest.frameSize.w > size.width || y + manifest.frameSize.h > size.height) {
      problems.push(`${name}: strip at ${String(x)},${String(y)} × ${String(anim.frames)} frames leaves ${anim.file}`);
    }
  }
  return problems;
}
