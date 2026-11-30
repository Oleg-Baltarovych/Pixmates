// M1-30 acceptance: after 8 character switches the stage holds what it held before them — the live frame textures,
// texture sources and decoded atlas bitmaps return to the baseline of one character on stage. Real `createActor` /
// `destroyActor` (Pixi objects are plain JS until a renderer uploads them), driven through the switch slot exactly as
// the stage drives it; only the atlas fetch/decode is replaced (no DOM in Vitest). The cycles include a superseded
// target, one main drops (abort), a failed atlas and a build that lands after it was superseded.
import { BufferImageSource, type Texture, type TextureSource } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import {
  createActor,
  destroyActor,
  type Actor,
  type AtlasLoader,
  type Entry,
} from '../../../src/renderer/stage/actor.ts';
import { SwitchSlot, type SlotTarget } from '../../../src/renderer/stage/switch-slot.ts';

const FRAME = { w: 4, h: 4 };

/** A small pack: a front idle (2 frames) and a sided walk (3 frames, mirrored too). */
function entry(key: string, slot: Entry['slot']): Entry {
  return {
    key,
    slot,
    frameSize: FRAME,
    anchor: { x: 0.5, y: 1 },
    animations: {
      idle_a: { frames: 2, fps: 4, loop: true, origin: { x: 0, y: 0 } },
      walk: { frames: 3, fps: 8, loop: true, origin: { x: 0, y: 4 }, facing: 'right' },
    },
    fallbacks: {},
    atlasUrl: `app://characters/${key}/atlas.png`,
    scale: 4,
  };
}
const signature = (e: Entry): string => `${e.key}|${e.atlasUrl}`;

/** Every Pixi texture / source any built actor made, and the decoded bitmaps not yet released. */
function ledger() {
  const textures = new Set<Texture>();
  const sources = new Set<TextureSource>();
  let openBitmaps = 0;
  const failing = new Set<string>();
  const load: AtlasLoader = (url) => {
    if ([...failing].some((key) => url.includes(`/${key}/`))) return Promise.reject(new Error('atlas: HTTP 404'));
    const width = 12;
    const height = 8;
    const alpha = new Uint8Array(width * height).fill(255);
    openBitmaps += 1;
    const source = new BufferImageSource({
      resource: new Uint8Array(width * height * 4),
      width,
      height,
      format: 'rgba8unorm',
    });
    let released = false;
    return Promise.resolve({
      source,
      mask: { width, height, alpha },
      release: () => {
        expect(released).toBe(false); // closed once
        released = true;
        openBitmaps -= 1;
      },
    });
  };
  const track = (actor: Actor): Actor => {
    for (const map of [actor.textures, actor.mirroredTextures])
      for (const list of map.values()) for (const t of list) textures.add(t);
    if (actor.label) textures.add(actor.label.texture);
    for (const s of actor.sources) sources.add(s);
    return actor;
  };
  const live = () => ({
    textures: [...textures].filter((t) => !t.destroyed).length,
    sources: [...sources].filter((s) => !s.destroyed).length,
    bitmaps: openBitmaps,
  });
  return { load, track, live, failing };
}

/** Lets settled builds run their continuations. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('switch resources', () => {
  it('returns to the baseline after 8 switches (with superseded, aborted and failed targets)', async () => {
    const books = ledger();
    const reports: string[] = [];
    let active = books.track(await createActor(entry('maid', 'active'), books.load));
    const baseline = books.live();
    expect(baseline).toEqual({ textures: 2 + 3 + 3, sources: 1, bitmaps: 1 });

    const slot = new SwitchSlot<Actor>({
      build: async (target: SlotTarget) => books.track(await createActor(entry(target.key, 'incoming'), books.load)),
      destroy: destroyActor,
      report: (key, ok) => reports.push(`${key}:${String(ok)}`),
      failed: () => undefined,
    });
    /** One `stage:characters` from main, as the stage applies it: adopt → the replaced actor is freed. */
    const push = (incoming: string | undefined): void => {
      const target = incoming === undefined ? undefined : entry(incoming, 'incoming');
      const adopted = slot.payload(target && { key: target.key, signature: signature(target) }, [
        signature(active.entry),
      ]);
      if (adopted) {
        destroyActor(active);
        active = adopted;
      }
    };
    /** Main's side of one committed switch: target pushed, loaded, committed (the target comes back as active). */
    const commit = async (to: string): Promise<void> => {
      push(to);
      await flush();
      expect(reports.at(-1)).toBe(`${to}:true`);
      const adopted = slot.payload(undefined, [signature(entry(to, 'active'))]);
      expect(adopted?.id).toBe(to);
      if (adopted) {
        destroyActor(active);
        active = adopted;
      }
    };

    const cast = ['witch', 'ronin', 'kitsune', 'maid'];
    for (let i = 0; i < 8; i++) {
      const to = cast[i % cast.length] ?? 'maid';
      if (i === 2) {
        push('knight'); // superseded while loading: its build lands after the new target and is freed
        push(to);
        await flush();
        expect(slot.state.kind).toBe('ready');
        const adopted = slot.payload(undefined, [signature(entry(to, 'active'))]);
        if (adopted) {
          destroyActor(active);
          active = adopted;
        }
        continue;
      }
      if (i === 4) {
        push('knight'); // built and reported, then main aborts it (timeout / refused): freed, never drawn
        await flush();
        push(undefined);
        books.failing.add('ghost');
        push('ghost'); // a missing atlas: reported as not loaded, nothing kept
        await flush();
        expect(reports.at(-1)).toBe('ghost:false');
        push(undefined);
      }
      await commit(to);
      expect(books.live()).toEqual(baseline);
    }
    expect(active.id).toBe('maid');
    expect(books.live()).toEqual(baseline);

    destroyActor(active);
    expect(books.live()).toEqual({ textures: 0, sources: 0, bitmaps: 0 });
  });

  it('frees the ready target and a late build on teardown', async () => {
    const books = ledger();
    const slot = new SwitchSlot<Actor>({
      build: async (target) => books.track(await createActor(entry(target.key, 'incoming'), books.load)),
      destroy: destroyActor,
      report: () => undefined,
      failed: () => undefined,
    });
    slot.payload({ key: 'witch', signature: signature(entry('witch', 'incoming')) }, []);
    await flush();
    slot.payload({ key: 'ronin', signature: signature(entry('ronin', 'incoming')) }, []);
    slot.teardown();
    await flush();
    expect(books.live()).toEqual({ textures: 0, sources: 0, bitmaps: 0 });
  });
});
