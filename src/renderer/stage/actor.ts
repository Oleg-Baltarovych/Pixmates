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
  /** FX anchor per frame of each animation, authored facing: the manifest's `fx`, else the opaque-bbox top-centre. */
  readonly anchors: ReadonlyMap<string, readonly FramePoint[]>;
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

async function loadAtlas(url: string): Promise<{ bitmap: ImageBitmap; mask: AlphaMask }> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`atlas ${url}: HTTP ${String(response.status)}`);
  const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none' });
  try {
    // The alpha hit-test reads the atlas once (rules/render.md: hit-test against the current frame).
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('2d context unavailable');
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const alpha = new Uint8Array(bitmap.width * bitmap.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3] ?? 0;
    return { bitmap, mask: { width: bitmap.width, height: bitmap.height, alpha } };
  } catch (error) {
    bitmap.close();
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

/** Frees the actor's timers, sprites, textures and sources. */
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
}

/** Loads `entry`'s atlas and builds its actor (hidden, no pose yet). A failure frees whatever was built. */
export async function createActor(entry: Entry): Promise<Actor> {
  const { bitmap, mask } = await loadAtlas(entry.atlasUrl);
  const textures = new Map<string, Texture[]>();
  const mirroredTextures = new Map<string, Texture[]>();
  const sources: TextureSource[] = [];
  const anchors = new Map<string, readonly FramePoint[]>();
  try {
    const source = new ImageSource({ resource: bitmap, scaleMode: 'nearest', autoGenerateMipmaps: false });
    sources.push(source);
    for (const [name, anim] of Object.entries(entry.animations)) {
      const sided = anim.facing !== undefined && anim.facing !== 'front';
      const list: Texture[] = [];
      const mirroredList: Texture[] = [];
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
      textures.set(name, list);
      if (sided) mirroredTextures.set(name, mirroredList);
      // Once per frame, from the mask the hit-test already keeps (only packs without `fx` scan it).
      anchors.set(name, frameAnchors(anim, entry.frameSize, mask));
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
      anchors,
      fxLayer: new Container(),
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
    // Partial build: free whatever was created before the throw, and the atlas bitmap.
    destroyGpu([textures, mirroredTextures], sources);
    bitmap.close();
    throw error;
  }
}
