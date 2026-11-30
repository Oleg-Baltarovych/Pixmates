// The shared FX marks atlas on the GPU (plan M1-29; rules/render.md: one atlas per character + the shared FX atlas):
// `stage:characters.fx` → one texture per mark and cover frame (nearest filtering; each cover strip at its own frame
// size, D-33), shared by every actor's FX sprites. Built once per atlas URL, freed on a change and on teardown. Builds
// and frees GPU resources only.
import { ImageSource, Rectangle, Texture } from 'pixi.js';
import type { PayloadOf } from '../../shared/ipc.ts';
import type { MarkStrip } from './fx.ts';

export type FxAtlasEntry = NonNullable<PayloadOf<'stage:characters'>['fx']>;

export interface FxAtlas {
  readonly entry: FxAtlasEntry;
  /** Frame textures by mark or cover name (the contract refuses a cover named like a mark). */
  readonly textures: ReadonlyMap<string, readonly Texture[]>;
  /** Playback of every mark and cover strip by name (`planMarks`). */
  readonly strips: Readonly<Record<string, MarkStrip>>;
  readonly source: ImageSource;
  /** Pixi's `destroy` frees the GPU copy only; the decoded bitmap is closed with the atlas. */
  readonly bitmap: ImageBitmap;
}

/** Every mark and cover strip with its frame size (both records come from the validated contract). */
function stripsOf(entry: FxAtlasEntry) {
  return [
    ...Object.entries(entry.marks).map(([name, strip]) => ({ name, strip, size: entry.frameSize })),
    ...Object.entries(entry.covers).map(([name, strip]) => ({ name, strip, size: strip.frameSize })),
  ];
}

/** Loads `entry`'s PNG and cuts it into mark and cover frames. */
export async function createFxAtlas(entry: FxAtlasEntry): Promise<FxAtlas> {
  const response = await fetch(entry.url);
  if (!response.ok) throw new Error(`fx atlas: HTTP ${String(response.status)}`);
  const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none' });
  const textures = new Map<string, Texture[]>();
  let source: ImageSource | undefined;
  try {
    source = new ImageSource({ resource: bitmap, scaleMode: 'nearest', autoGenerateMipmaps: false });
    for (const { name, strip, size } of stripsOf(entry)) {
      const { w, h } = size;
      const list: Texture[] = [];
      textures.set(name, list);
      for (let f = 0; f < strip.frames; f++) {
        // Main checked every strip against the real PNG; a strip past this bitmap is skipped, never a GPU fault.
        const x = strip.origin.x + f * w;
        if (x + w > bitmap.width || strip.origin.y + h > bitmap.height) {
          if (import.meta.env.DEV) console.warn(`[fx] ${name}: ${String(strip.frames - f)} frame(s) past the atlas`);
          break;
        }
        list.push(new Texture({ source, frame: new Rectangle(x, strip.origin.y, w, h) }));
      }
    }
  } catch (error) {
    // A failed build frees what it made, the bitmap included (the caller never sees a half atlas to free).
    for (const list of textures.values()) for (const t of list) t.destroy();
    source?.destroy();
    bitmap.close();
    throw error;
  }
  const strips = Object.fromEntries(
    stripsOf(entry).map(({ name, strip }) => [name, { frames: strip.frames, fps: strip.fps, loop: strip.loop }]),
  );
  return { entry, textures, strips, source, bitmap };
}

/** Frees the mark textures and their source (sprites showing them must be gone or re-textured first). */
export function destroyFxAtlas(atlas: FxAtlas): void {
  for (const list of atlas.textures.values()) for (const t of list) t.destroy();
  atlas.source.destroy();
  atlas.bitmap.close();
}
