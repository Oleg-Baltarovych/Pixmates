// M1-30 acceptance: after 8 character switches the stage holds what it held before them — the live frame textures,
// texture sources and decoded atlas bitmaps return to the baseline of one character on stage. Real `createActor` /
// `destroyActor` (Pixi objects are plain JS until a renderer uploads them), driven through the switch slot and the
// commit hand-over (`handOver`) exactly as the stage drives them; only the atlas fetch/decode is replaced (no DOM in
// Vitest). The cycles include a superseded target, one main drops (abort), a failed atlas, a build that lands after it
// was superseded and a commit during a drag. Every Pixi `Texture` / `BufferImageSource` made is counted (the classes
// are subclassed below), so a partial build that throws half way is checked too.
import { BufferImageSource, Rectangle, Sprite, Texture } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createActor,
  destroyActor,
  type Actor,
  type AtlasLoader,
  type Entry,
} from '../../../src/renderer/stage/actor.ts';
import type { DragState } from '../../../src/renderer/stage/drag.ts';
import { isCoverMark } from '../../../src/renderer/stage/fx.ts';
import { handOver } from '../../../src/renderer/stage/hand-over.ts';
import { buildSignature, SwitchSlot, type SlotTarget } from '../../../src/renderer/stage/switch-slot.ts';

/** Every texture / source made, and the faults a test injects (the n-th texture throws, the label glyph throws). */
const made = vi.hoisted(() => ({
  textures: new Set<{ destroyed: boolean }>(),
  sources: new Set<{ destroyed: boolean }>(),
  failTextureAt: -1,
  failLabel: false,
}));

vi.mock('pixi.js', async (importOriginal) => {
  const pixi = await importOriginal<typeof import('pixi.js')>();
  class CountedTexture extends pixi.Texture {
    constructor(...args: ConstructorParameters<typeof pixi.Texture>) {
      if (made.failTextureAt === made.textures.size) throw new Error('texture: out of memory');
      super(...args);
      made.textures.add(this);
    }
  }
  class CountedSource extends pixi.BufferImageSource {
    constructor(...args: ConstructorParameters<typeof pixi.BufferImageSource>) {
      super(...args);
      made.sources.add(this);
    }
  }
  return { ...pixi, Texture: CountedTexture, BufferImageSource: CountedSource };
});

vi.mock('../../../src/renderer/stage/label.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/renderer/stage/label.ts')>();
  return {
    labelGlyph: (letter: string) => {
      if (made.failLabel) throw new Error('label: glyph');
      return actual.labelGlyph(letter);
    },
  };
});

afterEach(() => {
  made.textures.clear();
  made.sources.clear();
  made.failTextureAt = -1;
  made.failLabel = false;
});

const FRAME = { w: 4, h: 4 };

/** A small pack: a front idle (2 frames) and a sided walk (3 frames, mirrored too). */
function entry(key: string, slot: Entry['slot'], label?: Entry['label']): Entry {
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
    ...(label === undefined ? {} : { label }),
  };
}
const targetOf = (key: string): SlotTarget => ({ key, signature: buildSignature(entry(key, 'incoming')) });

/** The atlas loader (no DOM): decoded bitmaps not yet released, and keys whose atlas fails. */
function atlases() {
  let open = 0;
  const failing = new Set<string>();
  const load: AtlasLoader = (url) => {
    if ([...failing].some((key) => url.includes(`/${key}/`))) return Promise.reject(new Error('atlas: HTTP 404'));
    const width = 12;
    const height = 8;
    open += 1;
    let released = false;
    return Promise.resolve({
      source: new BufferImageSource({
        resource: new Uint8Array(width * height * 4),
        width,
        height,
        format: 'rgba8unorm',
      }),
      mask: { width, height, alpha: new Uint8Array(width * height).fill(255) },
      release: () => {
        expect(released).toBe(false); // closed once
        released = true;
        open -= 1;
      },
    });
  };
  const live = () => ({
    textures: [...made.textures].filter((t) => !t.destroyed).length,
    sources: [...made.sources].filter((s) => !s.destroyed).length,
    bitmaps: open,
  });
  return { load, live, failing };
}

/** Lets settled builds run their continuations. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const NOTHING = { textures: 0, sources: 0, bitmaps: 0 };

describe('switch resources', () => {
  it('returns to the baseline after 8 switches (with superseded, aborted and failed targets, and a drag)', async () => {
    const books = atlases();
    const reports: string[] = [];
    let onStage = [await createActor(entry('maid', 'active'), books.load)];
    const baseline = books.live();
    expect(baseline).toEqual({ textures: 2 + 3 + 3, sources: 1, bitmaps: 1 });

    const slot = new SwitchSlot<Actor>({
      build: (target: SlotTarget) => createActor(entry(target.key, 'incoming'), books.load),
      destroy: destroyActor,
      report: (key, ok) => reports.push(`${key}:${String(ok)}`),
      failed: () => undefined,
    });
    let drag: DragState<Actor> | undefined;
    /** One `stage:characters` from main, as the stage applies it: adopt → `handOver` → the replaced actors freed. */
    const push = (incoming: string | undefined, active = onStage.map((a) => buildSignature(a.entry))): void => {
      const adopted = slot.payload(incoming === undefined ? undefined : targetOf(incoming), active);
      if (!adopted) return;
      const swap = handOver(onStage, adopted, drag, isCoverMark);
      for (const old of swap.replaced) destroyActor(old);
      onStage = [adopted];
      drag = swap.drag;
    };
    /** Main's side of one committed switch: target pushed, loaded, committed (the target comes back as active). */
    const commit = async (to: string): Promise<void> => {
      push(to);
      await flush();
      expect(reports.at(-1)).toBe(`${to}:true`);
      push(undefined, [buildSignature(entry(to, 'active'))]);
      expect(onStage.map((a) => a.id)).toEqual([to]);
    };

    const cast = ['witch', 'ronin', 'kitsune', 'maid'];
    for (let i = 0; i < 8; i++) {
      const to = cast[i % cast.length] ?? 'maid';
      if (i === 2) {
        push('knight'); // superseded while loading: its build lands after the new target and is freed
        push(to);
        await flush();
        expect(slot.state.kind).toBe('ready');
        push(undefined, [buildSignature(entry(to, 'active'))]);
        expect(books.live()).toEqual(baseline);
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
      if (i === 6) {
        const held = onStage[0];
        if (!held) throw new Error('nothing on stage');
        held.held = true;
        drag = {
          actor: held,
          pointerId: 1,
          dx: 0,
          dy: 0,
          startX: 0,
          startY: 0,
          moved: true,
          pivot: held.pivot,
          track: [],
        };
      }
      await commit(to);
      if (i === 6) {
        expect(drag?.actor).toBe(onStage[0]); // the hand moved to the newcomer; the old actor is freed
        expect(onStage[0]?.held).toBe(false); // the stage applies the carry (`main.ts`); the helper only reports it
        drag = undefined;
      }
      expect(books.live()).toEqual(baseline);
    }
    expect(onStage.map((a) => a.id)).toEqual(['maid']);
    expect(books.live()).toEqual(baseline);

    for (const actor of onStage) destroyActor(actor);
    expect(books.live()).toEqual(NOTHING);
  });

  it('a commit under the poof frees the old cover sprite with its actor, keeps the shared FX texture, carries the cloud (D-33)', async () => {
    const books = atlases();
    const fxSource = new BufferImageSource({
      resource: new Uint8Array(4 * 4 * 4),
      width: 4,
      height: 4,
      format: 'rgba8unorm',
    });
    const cloudFrame = new Texture({ source: fxSource, frame: new Rectangle(0, 0, 4, 4) });
    const maid = await createActor(entry('maid', 'active'), books.load);
    const cloud = { mark: 'poof', untilMs: 5_000, start: 1_000, end: 1_417 };
    maid.marks = [{ mark: 'heart', untilMs: null, start: 900, end: null }, cloud];
    const sprite = new Sprite(cloudFrame);
    maid.markSprites.set('poof', sprite);
    maid.fxLayer.addChild(sprite);
    const witch = await createActor(entry('witch', 'incoming'), books.load);

    const swap = handOver([maid], witch, undefined, isCoverMark);
    for (const old of swap.replaced) destroyActor(old);
    expect(sprite.destroyed).toBe(true);
    expect(cloudFrame.destroyed).toBe(false); // shared, freed only with the FX atlas
    expect(swap.covers).toEqual([cloud]); // the head mark stays with the old pose

    destroyActor(witch);
    cloudFrame.destroy();
    fxSource.destroy();
    expect(books.live()).toEqual(NOTHING);
  });

  it('frees the ready target and a late build on teardown', async () => {
    const books = atlases();
    const slot = new SwitchSlot<Actor>({
      build: (target) => createActor(entry(target.key, 'incoming'), books.load),
      destroy: destroyActor,
      report: () => undefined,
      failed: () => undefined,
    });
    slot.payload(targetOf('witch'), []);
    await flush();
    slot.payload(targetOf('ronin'), []);
    slot.teardown();
    await flush();
    expect(books.live()).toEqual(NOTHING);
  });

  // Review M1-30 item 3: the atlas loads, then the build throws half way (a frame texture, or the label glyph after
  // every frame texture exists): the partial build and the decoded atlas are freed (`actor.ts` catch).
  it.each([
    ['a frame texture throws', () => (made.failTextureAt = 3)],
    ['the label glyph throws', () => (made.failLabel = true)],
  ])('frees a partial build when %s', async (_name, inject) => {
    const books = atlases();
    inject();
    await expect(createActor(entry('witch', 'incoming', 'A'), books.load)).rejects.toThrow();
    expect(made.textures.size + made.sources.size).toBeGreaterThan(0); // it did get half way
    expect(books.live()).toEqual(NOTHING);
  });
});
