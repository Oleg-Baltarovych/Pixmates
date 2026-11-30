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
}

/** Loads `entry`'s PNG and cuts it into mark frames. */
export async function createFxAtlas(entry: FxAtlasEntry): Promise<FxAtlas> {
  const response = await fetch(entry.url);
  if (!response.ok) throw new Error(`fx atlas: HTTP ${String(response.status)}`);
  const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none' });
  const source = new ImageSource({ resource: bitmap, scaleMode: 'nearest', autoGenerateMipmaps: false });
  const textures = new Map<string, Texture[]>();
  const { w, h } = entry.frameSize;
  for (const [name, mark] of Object.entries(entry.marks)) {
    const list: Texture[] = [];
    for (let f = 0; f < mark.frames; f++) {
      // Main checked every strip against the real PNG; a strip past this bitmap is skipped, never a GPU fault.
      const x = mark.origin.x + f * w;
      if (x + w > bitmap.width || mark.origin.y + h > bitmap.height) break;
      list.push(new Texture({ source, frame: new Rectangle(x, mark.origin.y, w, h) }));
    }
    textures.set(name, list);
  }
  return { entry, textures, source };
}

/** Frees the mark textures and their source (sprites showing them must be gone or re-textured first). */
export function destroyFxAtlas(atlas: FxAtlas): void {
  for (const list of atlas.textures.values()) for (const t of list) t.destroy();
  atlas.source.destroy();
}
