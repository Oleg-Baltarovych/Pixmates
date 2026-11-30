// One character on the stage (plan M1 Renderer, M1-27): its atlas, cut into frame textures (nearest filtering), plus
// mirrored frames for the sided animations, and the sprite that shows them. Where it stands and which frame it shows
// come from `main.ts` (frame-state or the dev cycle); this module only builds and frees GPU resources.
import {
  BufferImageSource,
  Container,
  groupD8,
  ImageSource,
  Rectangle,
  Sprite,
  Texture,
  type TextureSource,
} from 'pixi.js';
import type { Motion } from '../../shared/motion.ts';
import type { PayloadOf } from '../../shared/ipc.ts';
import type { Facing, FramePoint } from '../../shared/pack.ts';
import { lowestOpaqueRow } from './anchor.ts';
import { frameAnchors, type LiveMark } from './fx.ts';
import type { AlphaMask, FrameRect } from './hit-test.ts';
import { labelGlyph } from './label.ts';

export type Entry = PayloadOf<'stage:characters'>['entries'][number];

/** What the actor plays: a frame-state's pose, or a dev-cycle step; `start` is on the stage clock (`performance.now()`). */
export interface Pose {
  readonly anim: string;
  readonly facing: Facing;
  readonly playback: 'fwd' | 'rev';
  readonly motion: Motion;
  readonly start: number;
  /** What stands on the surface (main's frame-state `rest`, D-32); the dev cycle uses the anchor. */
  readonly rest: PayloadOf<'stage:frame-state'>['rest'];
}

export interface Actor {
  readonly id: string;
  readonly entry: Entry;
  readonly sprite: Sprite;
  readonly label: Sprite | undefined;
  readonly mask: AlphaMask;
  readonly textures: ReadonlyMap<string, readonly Texture[]>;
  /** Mirrored frames of the sided (`facing` right/left) animations, for travel the other way (ADR 010). */
  readonly mirroredTextures: ReadonlyMap<string, readonly Texture[]>;
  readonly sources: readonly TextureSource[];
  /** Frees the decoded atlas image (`LoadedAtlas.release`). */
  readonly releaseAtlas: () => void;
  /** FX anchor per frame of each animation, authored facing: the manifest's `fx`, else the opaque-bbox top-centre. */
  readonly anchors: ReadonlyMap<string, readonly FramePoint[]>;
  /** Lowest opaque row (frame px) of each animation with its own pivot: where it rests on the floor (D-32). */
  readonly lowestRows: ReadonlyMap<string, number>;
  /** Above the body and label: one sprite per mark shown (textures from the shared FX atlas, never owned here). */
  readonly fxLayer: Container;
  readonly markSprites: Map<string, Sprite>;
  /** The marks the latest frame-state lists, on the stage clock (`receiveMarks`). */
  marks: readonly LiveMark[];
  scale: number;
  /** Foot pivot, overlay DIP. */
  pivot: { x: number; y: number };
  pose: Pose | undefined;
  /** Shown frame (hit-test). */
  rect: FrameRect;
  mirrored: boolean;
  /** The pointer owns the pivot (drag, and after the drop until the next frame-state). */
  held: boolean;
  /** The pose moves every rendered frame (a flight): the ticker drives it. */
  continuous: boolean;
  frameTimer: ReturnType<typeof setTimeout> | undefined;
  cycleTimer: ReturnType<typeof setTimeout> | undefined;
  cycleStep: number;
}

/** A decoded atlas: its texture source (not yet on the GPU), the alpha mask, and how to free the decoded image. */
export interface LoadedAtlas {
  readonly source: TextureSource;
  readonly mask: AlphaMask;
  /** Frees the decoded image (Pixi's `destroy` frees only the GPU copy). Called once, with the actor. */
  readonly release: () => void;
}

/** Fetches and decodes an atlas; a rejection has freed whatever it made. */
export type AtlasLoader = (url: string) => Promise<LoadedAtlas>;

/** Character atlas bitmaps decoded by `loadAtlas` and not yet closed (dev leak log, M1-30; counted in dev only). */
let openAtlases = 0;
export const openAtlasCount = (): number => openAtlases;
const countAtlas = (delta: 1 | -1): void => {
  if (import.meta.env.DEV) openAtlases += delta;
};

/** The stage's loader: `app://` fetch, decoded once to an `ImageBitmap` plus its alpha mask. */
export async function loadAtlas(url: string): Promise<LoadedAtlas> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`atlas ${url}: HTTP ${String(response.status)}`);
  const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none' });
  countAtlas(1);
  const close = (): void => {
    bitmap.close();
    countAtlas(-1);
  };
  try {
    // The alpha hit-test reads the atlas once (rules/render.md: hit-test against the current frame).
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('2d context unavailable');
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const alpha = new Uint8Array(bitmap.width * bitmap.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3] ?? 0;
    const source = new ImageSource({ resource: bitmap, scaleMode: 'nearest', autoGenerateMipmaps: false });
    return {
      source,
      mask: { width: bitmap.width, height: bitmap.height, alpha },
      release: close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

function destroyGpu(
  textures: readonly ReadonlyMap<string, readonly Texture[]>[],
  sources: readonly TextureSource[],
): void {
  for (const map of textures) for (const list of map.values()) for (const t of list) t.destroy();
  for (const source of sources) source.destroy();
}

/** Frees the actor's timers, sprites, textures, sources and decoded atlas image. Call once per actor. */
export function destroyActor(actor: Actor): void {
  clearTimeout(actor.frameTimer);
  clearTimeout(actor.cycleTimer);
  // The body shows a frame texture (freed below) or `Texture.EMPTY` (shared, never destroyed); the label owns its own;
  // mark sprites show the shared FX atlas's textures (freed with the atlas), so only the sprites go here.
  actor.fxLayer.destroy({ children: true });
  actor.markSprites.clear();
  actor.sprite.destroy();
  const labelTexture = actor.label?.texture;
  actor.label?.destroy();
  labelTexture?.destroy();
  destroyGpu([actor.textures, actor.mirroredTextures], actor.sources);
  actor.releaseAtlas();
}

/**
 * Loads `entry`'s atlas and builds its actor (hidden, off stage, no pose yet: nothing reaches the GPU until it is
 * drawn). A failure frees whatever was built. `load` is replaced only in tests (no DOM there).
 */
export async function createActor(entry: Entry, load: AtlasLoader = loadAtlas): Promise<Actor> {
  const { source, mask, release } = await load(entry.atlasUrl);
  const textures = new Map<string, Texture[]>();
  const mirroredTextures = new Map<string, Texture[]>();
  const sources: TextureSource[] = [source];
  const anchors = new Map<string, readonly FramePoint[]>();
  const lowestRows = new Map<string, number>();
  try {
    for (const [name, anim] of Object.entries(entry.animations)) {
      const sided = anim.facing !== undefined && anim.facing !== 'front';
      // Registered before they fill: a throw half way frees every texture already made (the catch reads the maps).
      const list: Texture[] = [];
      const mirroredList: Texture[] = [];
      textures.set(name, list);
      if (sided) mirroredTextures.set(name, mirroredList);
      for (let f = 0; f < anim.frames; f++) {
        const frame = new Rectangle(
          anim.origin.x + f * entry.frameSize.w,
          anim.origin.y,
          entry.frameSize.w,
          entry.frameSize.h,
        );
        list.push(new Texture({ source, frame }));
        // Mirrored inside the frame; `spriteTopLeft` places it so the flip is about the foot pivot.
        if (sided) mirroredList.push(new Texture({ source, frame, rotate: groupD8.MIRROR_HORIZONTAL }));
      }
      // Once per frame, from the mask the hit-test already keeps (only packs without `fx` scan it).
      anchors.set(name, frameAnchors(anim, entry.frameSize, mask));
      // Only a pivot of its own (a seat) can rest on its lowest row (main's `restOf`); the others stand on the anchor.
      const lowest = anim.anchor ? lowestOpaqueRow(mask, anim, entry.frameSize) : undefined;
      if (lowest !== undefined) lowestRows.set(name, lowest);
    }
    let label: Sprite | undefined;
    if (entry.label !== undefined) {
      const glyph = labelGlyph(entry.label);
      const labelSource = new BufferImageSource({
        resource: glyph.rgba,
        width: glyph.width,
        height: glyph.height,
        format: 'rgba8unorm',
        scaleMode: 'nearest',
        autoGenerateMipmaps: false,
      });
      sources.push(labelSource);
      label = new Sprite(new Texture({ source: labelSource }));
    }
    const sprite = new Sprite(Texture.EMPTY);
    sprite.visible = false;
    if (label) label.visible = false;
    return {
      id: entry.key,
      entry,
      sprite,
      label,
      mask,
      textures,
      mirroredTextures,
      sources,
      releaseAtlas: release,
      anchors,
      lowestRows,
      fxLayer: new Container({ sortableChildren: true }), // covers (zIndex 1) above the marks (D-33)
      markSprites: new Map(),
      marks: [],
      scale: entry.scale,
      pivot: { x: 0, y: 0 },
      pose: undefined,
      rect: { x: 0, y: 0, w: entry.frameSize.w, h: entry.frameSize.h },
      mirrored: false,
      held: false,
      continuous: false,
      frameTimer: undefined,
      cycleTimer: undefined,
      cycleStep: 0,
    };
  } catch (error) {
    // Partial build: free whatever was created before the throw, and the decoded atlas.
    destroyGpu([textures, mirroredTextures], sources);
    release();
    throw error;
  }
}
