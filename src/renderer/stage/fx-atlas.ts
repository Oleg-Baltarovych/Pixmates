// The shared FX marks atlas on the GPU (plan M1-29; rules/render.md: one atlas per character + the shared FX atlas):
// `stage:characters.fx` → one texture per mark frame (nearest filtering), shared by every actor's mark sprites. Built
// once per atlas URL, freed on a change and on teardown. Builds and frees GPU resources only.
import { ImageSource, Rectangle, Texture } from 'pixi.js';
import type { PayloadOf } from '../../shared/ipc.ts';

export type FxAtlasEntry = NonNullable<PayloadOf<'stage:characters'>['fx']>;

export interface FxAtlas {
  readonly entry: FxAtlasEntry;
  readonly textures: ReadonlyMap<string, readonly Texture[]>;
  readonly source: ImageSource;
  /** Pixi's `destroy` frees the GPU copy only; the decoded bitmap is closed with the atlas. */
  readonly bitmap: ImageBitmap;
}

/** Loads `entry`'s PNG and cuts it into mark frames. */
export async function createFxAtlas(entry: FxAtlasEntry): Promise<FxAtlas> {
  const response = await fetch(entry.url);
  if (!response.ok) throw new Error(`fx atlas: HTTP ${String(response.status)}`);
  const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none' });
  const textures = new Map<string, Texture[]>();
  let source: ImageSource | undefined;
  try {
    source = new ImageSource({ resource: bitmap, scaleMode: 'nearest', autoGenerateMipmaps: false });
    const { w, h } = entry.frameSize;
    for (const [name, mark] of Object.entries(entry.marks)) {
      const list: Texture[] = [];
      textures.set(name, list);
      for (let f = 0; f < mark.frames; f++) {
        // Main checked every strip against the real PNG; a strip past this bitmap is skipped, never a GPU fault.
        const x = mark.origin.x + f * w;
        if (x + w > bitmap.width || mark.origin.y + h > bitmap.height) break;
        list.push(new Texture({ source, frame: new Rectangle(x, mark.origin.y, w, h) }));
      }
    }
  } catch (error) {
    // A failed build frees what it made, the bitmap included (the caller never sees a half atlas to free).
    for (const list of textures.values()) for (const t of list) t.destroy();
    source?.destroy();
    bitmap.close();
    throw error;
  }
  return { entry, textures, source, bitmap };
}

/** Frees the mark textures and their source (sprites showing them must be gone or re-textured first). */
export function destroyFxAtlas(atlas: FxAtlas): void {
  for (const list of atlas.textures.values()) for (const t of list) t.destroy();
  atlas.source.destroy();
  atlas.bitmap.close();
}
