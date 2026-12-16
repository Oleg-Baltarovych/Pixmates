// M1-17: the M1 IPC contracts (plan M1 Design → IPC, SPEC §3.2) accept what the two ends need and reject malformed,
// out-of-bounds, oversize or mis-tagged payloads. Sender role checks: tests/unit/main/ipc-handle.test.ts.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { INPUT_LIMITS } from '../../../src/content/behavior.ts';
import { PHYSICS } from '../../../src/content/physics.ts';
import type { AnimName, Effect, FxMark, PointerInput } from '../../../src/core/types.ts';
import { CHARACTER_NAME_KEYS, isMessageKey } from '../../../src/i18n/keys.ts';
import { FX_ATLAS_URL } from '../../../src/shared/app-scheme.ts';
import {
  ATLAS_URL,
  CHANNEL,
  FRAME_FX_MARKS,
  IPC,
  LIMITS,
  MENU_ITEMS,
  type PayloadOf,
  type StageInput,
} from '../../../src/shared/ipc.ts';
import { FX_LIMITS, PACK_LIMITS, RESERVED_PACK_IDS, type Facing } from '../../../src/shared/pack.ts';
import type { Motion } from '../../../src/shared/motion.ts';

const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown): boolean =>
  schema.safeParse(value).success;

const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const;

/** Renderer → main keys that must never pass: prototype names, path parts, reserved hosts, labels, bad shapes. */
const BAD_PACK_KEYS = [
  '__proto__',
  'constructor',
  'toString',
  '.',
  '..',
  ...RESERVED_PACK_IDS,
  'A',
  '',
  'a/b',
  'x'.repeat(65),
];

/** `readonly` stripped deeply, so a zod output (mutable) and a core type (readonly) compare as equal shapes. */
type DeepWritable<T> = T extends readonly (infer U)[]
  ? DeepWritable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepWritable<T[K]> }
    : T;
type Show = Extract<Effect, { type: 'Show' }>;
type FrameState = PayloadOf<'stage:frame-state'>;

describe('type parity with the core (M1-17 review)', () => {
  it('frame-state carries exactly the Show fields the core emits', () => {
    expectTypeOf<DeepWritable<FrameState['motion']>>().toEqualTypeOf<DeepWritable<Show['motion']>>();
    expectTypeOf<DeepWritable<FrameState['motion']>>().toEqualTypeOf<DeepWritable<Motion>>();
    expectTypeOf<FrameState['anim']>().toEqualTypeOf<AnimName>();
    expectTypeOf<FrameState['facing']>().toEqualTypeOf<Facing>();
    expectTypeOf<FrameState['playback']>().toEqualTypeOf<Show['playback']>();
  });

  it('stage:input is the core PointerInput without hover, with a bare context-menu', () => {
    type Expected = Exclude<PointerInput, { kind: 'hover' | 'context-menu' }> | { readonly kind: 'context-menu' };
    expectTypeOf<DeepWritable<StageInput>>().toEqualTypeOf<DeepWritable<Expected>>();
  });

  it('admits every point the core admits, and no more', () => {
    expect(LIMITS.coordMax).toBe(INPUT_LIMITS.coordDip);
  });
});

describe('stage:input (renderer → main union)', () => {
  const schema = IPC[CHANNEL.stageInput].request;
  const dragEnd = { kind: 'drag-end', x: 10, y: 20, vx: -300, vy: 1200 };

  it('accepts every input kind with its own payload', () => {
    for (const input of [
      { kind: 'pointer', x: 12.5, y: -3 },
      { kind: 'pointer-leave' },
      { kind: 'click' },
      { kind: 'drag-start' },
      dragEnd,
      { kind: 'drag-end', x: LIMITS.coordMax, y: -LIMITS.coordMax, vx: LIMITS.flingMax, vy: -LIMITS.flingMax },
      { kind: 'context-menu' },
    ]) {
      expect(accepts(schema, input), JSON.stringify(input)).toBe(true);
    }
  });

  it('rejects non-finite and out-of-range coordinates and speeds', () => {
    for (const bad of NON_FINITE) {
      expect(accepts(schema, { kind: 'pointer', x: bad, y: 0 })).toBe(false);
      for (const field of ['x', 'y', 'vx', 'vy']) expect(accepts(schema, { ...dragEnd, [field]: bad })).toBe(false);
    }
    expect(accepts(schema, { kind: 'pointer', x: 0, y: LIMITS.coordMax + 1 })).toBe(false);
    expect(accepts(schema, { ...dragEnd, x: -LIMITS.coordMax - 1 })).toBe(false);
  });

  it('caps a finite fling overshoot at flingMax, keeping its direction, instead of dropping the drag-end', () => {
    // A dropped drag-end would leave the core in `drag` (M1-17 review).
    const parse = (vx: number, vy: number) => schema.parse({ ...dragEnd, vx, vy });
    expect(parse(LIMITS.flingMax * 4, -LIMITS.flingMax)).toEqual({
      ...dragEnd,
      vx: LIMITS.flingMax,
      vy: -LIMITS.flingMax / 4,
    });
    expect(parse(-Number.MAX_VALUE, 0)).toEqual({ ...dragEnd, vx: -LIMITS.flingMax, vy: 0 });
    const huge = parse(3 * LIMITS.flingMax, -7 * LIMITS.flingMax);
    expect(huge).toMatchObject({ vy: -LIMITS.flingMax });
    if (huge.kind !== 'drag-end') return;
    expect(huge.vx / huge.vy).toBeCloseTo(-3 / 7, 12);
    expect(parse(-300, 1200)).toEqual(dragEnd); // in range: untouched
  });

  it('rejects unknown kinds, missing fields, extra keys and the bare M0 drag-end', () => {
    for (const bad of [
      { kind: 'drop-table' },
      { kind: 'hover', overOpaque: true }, // hover has its own channel (stage:hit)
      { kind: 'drag-end' },
      { kind: 'pointer', x: 1 },
      { kind: 'pointer', x: '1', y: 2 },
      { kind: 'click', x: 1, y: 2 },
      { kind: 'context-menu', x: 1, y: 2 },
      { ...dragEnd, extra: 1 },
      { x: 1, y: 2 },
      null,
      'click',
    ]) {
      expect(accepts(schema, bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('stage:frame-state (main → stage snapshot)', () => {
  const schema = IPC[CHANNEL.stageFrameState].payload;
  const segment = { durationMs: 400, x0: 100, y0: 200, vx: 300, vy: -500, gravity: 9600 };
  const base = {
    seq: 7,
    key: 'pixmates.maid',
    anim: 'idle_a',
    facing: 'front',
    playback: 'fwd',
    motion: { kind: 'still', x: 640, y: 1032 },
    sinceMs: 1_764_000_000_000,
    fx: [],
    visible: true,
    rest: 'anchor',
  };

  it('accepts still, walk and path motion with fx marks', () => {
    expect(accepts(schema, base)).toBe(true);
    const walk = { kind: 'walk', x0: 100, y: 1032, dir: 'left', steps: 40, stepDip: 6.4 };
    expect(accepts(schema, { ...base, anim: 'walk', facing: 'left', motion: walk })).toBe(true);
    expect(accepts(schema, { ...base, anim: 'turn', playback: 'rev' })).toBe(true);
    const path = { kind: 'path', segments: Array(PHYSICS.maxBounces + 1).fill(segment) };
    expect(accepts(schema, { ...base, anim: 'fall', motion: path })).toBe(true);
    const fx = [
      { mark: 'zzz', untilMs: null },
      { mark: 'sweat', untilMs: 1_764_000_000_000 },
      { mark: 'poof', untilMs: 1_764_000_000_417 }, // the switch cover (D-33)
    ];
    expect(accepts(schema, { ...base, fx })).toBe(true);
  });

  it('carries whether the character is visible (M1-26): a boolean, required', () => {
    expectTypeOf<FrameState['visible']>().toEqualTypeOf<boolean>();
    expect(accepts(schema, { ...base, visible: false })).toBe(true);
    expect(accepts(schema, { ...base, visible: undefined })).toBe(false);
    for (const bad of [0, 1, 'false', null])
      expect(accepts(schema, { ...base, visible: bad }), String(bad)).toBe(false);
  });

  it('says what stands on the surface (D-32): the anim anchor or its lowest opaque row, required', () => {
    expectTypeOf<FrameState['rest']>().toEqualTypeOf<'anchor' | 'lowest-row'>();
    expect(accepts(schema, { ...base, anim: 'sleep', rest: 'lowest-row' })).toBe(true);
    for (const bad of [undefined, null, 'feet', 'seat', 0, true])
      expect(accepts(schema, { ...base, rest: bad }), String(bad)).toBe(false);
  });

  it('admits exactly the core FX marks, each once', () => {
    expectTypeOf<(typeof FRAME_FX_MARKS)[number]>().toEqualTypeOf<FxMark>();
    expect(LIMITS.frameFxMax).toBe(FRAME_FX_MARKS.length);
  });

  it('bounds the path: one segment at least, at most maxBounces + 1, finite numbers in range', () => {
    expect(LIMITS.pathSegmentsMax).toBe(PHYSICS.maxBounces + 1);
    const withPath = (segments: unknown) => ({ ...base, motion: { kind: 'path', segments } });
    expect(accepts(schema, withPath([]))).toBe(false);
    expect(accepts(schema, withPath(Array(LIMITS.pathSegmentsMax + 1).fill(segment)))).toBe(false);
    for (const field of Object.keys(segment)) {
      for (const bad of NON_FINITE) {
        expect(accepts(schema, withPath([{ ...segment, [field]: bad }])), `${field}=${String(bad)}`).toBe(false);
      }
    }
    expect(accepts(schema, withPath([{ ...segment, durationMs: 0 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, durationMs: LIMITS.segmentMsMax + 1 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, x0: LIMITS.coordMax + 1 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, vy: LIMITS.speedMax + 1 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, gravity: -1 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, gravity: LIMITS.gravityMax + 1 }]))).toBe(false);
    expect(accepts(schema, withPath([{ ...segment, extra: 1 }]))).toBe(false);
  });

  it('bounds the walk and the still point', () => {
    const walk = { kind: 'walk', x0: 100, y: 1032, dir: 'right', steps: 40, stepDip: 6.4 };
    const withWalk = (patch: object) => ({ ...base, motion: { ...walk, ...patch } });
    expect(accepts(schema, withWalk({}))).toBe(true);
    expect(accepts(schema, withWalk({ steps: 1.5 }))).toBe(false);
    expect(accepts(schema, withWalk({ steps: -1 }))).toBe(false);
    expect(accepts(schema, withWalk({ steps: LIMITS.walkStepsMax + 1 }))).toBe(false);
    expect(accepts(schema, withWalk({ stepDip: 0 }))).toBe(false);
    expect(accepts(schema, withWalk({ stepDip: LIMITS.stepDipMax + 1 }))).toBe(false);
    expect(accepts(schema, withWalk({ dir: 'up' }))).toBe(false);
    expect(accepts(schema, withWalk({ y: Number.NaN }))).toBe(false);
    expect(accepts(schema, { ...base, motion: { kind: 'still', x: Number.POSITIVE_INFINITY, y: 0 } })).toBe(false);
    expect(accepts(schema, { ...base, motion: { kind: 'still', x: 0, y: 0, extra: 1 } })).toBe(false);
    expect(accepts(schema, { ...base, motion: { kind: 'teleport', x: 0, y: 0 } })).toBe(false);
  });

  it('rejects bad seq, key, anim, facing, playback, fx and extra keys', () => {
    for (const patch of [
      { seq: -1 },
      { seq: 1.5 },
      { seq: Number.MAX_SAFE_INTEGER + 2 },
      { key: '' },
      { key: '../x' },
      { anim: '__proto__' },
      { anim: 'Idle' },
      { facing: 'up' },
      { playback: 'back' },
      { sinceMs: undefined }, // a reloaded stage needs the start to resume a walk or a flight mid-way
      { sinceMs: -1 },
      { sinceMs: Number.NaN },
      { sinceMs: Number.POSITIVE_INFINITY },
      { sinceMs: LIMITS.timeMax + 1 },
      { sinceMs: '0' },
      { fx: [{ mark: 'vein', untilMs: null }] }, // not an M1 mark
      { fx: [{ mark: 'zzz' }] },
      { fx: [{ mark: 'zzz', untilMs: Number.NaN }] },
      { fx: [{ mark: 'zzz', untilMs: -1 }] },
      { fx: [{ mark: 'zzz', untilMs: null, extra: 1 }] },
      {
        fx: [
          { mark: 'zzz', untilMs: null },
          { mark: 'zzz', untilMs: 5 },
        ],
      },
      { fx: Array(LIMITS.frameFxMax + 1).fill({ mark: 'heart', untilMs: 1 }) },
      { extra: true },
    ]) {
      expect(accepts(schema, { ...base, ...patch }), JSON.stringify(patch)).toBe(false);
    }
    expect(accepts(schema, { ...base, fx: undefined })).toBe(false);
  });
});

describe('stage:loaded (stage → main)', () => {
  const schema = IPC[CHANNEL.stageLoaded].request;
  it('accepts a key and a result, nothing else', () => {
    expect(accepts(schema, { key: 'pixmates.witch', ok: true })).toBe(true);
    expect(accepts(schema, { key: 'pixmates.witch', ok: false })).toBe(true);
    for (const bad of [
      { key: 'pixmates.witch' },
      { key: 'pixmates.witch', ok: 'yes' },
      { key: 'x'.repeat(65), ok: true },
      { key: 'a/b', ok: true },
      { key: 'pixmates.witch', ok: true, error: 'stack' },
    ]) {
      expect(accepts(schema, bad), JSON.stringify(bad)).toBe(false);
    }
  });
  it('takes only a pack id: no prototype names, path parts, reserved hosts or lineup labels', () => {
    for (const key of BAD_PACK_KEYS) expect(accepts(schema, { key, ok: true }), key).toBe(false);
  });
});

describe('stage:characters (M1-17: fx anchors, fx atlas, slots)', () => {
  const schema = IPC[CHANNEL.stageCharacters].payload;
  const walk = { frames: 2, fps: 10, loop: true, origin: { x: 0, y: 56 }, facing: 'right' };
  const entry = {
    key: 'pixmates.maid',
    slot: 'active',
    frameSize: { w: 48, h: 56 },
    anchor: { x: 0.5, y: 1 },
    animations: {
      idle_a: { frames: 1, fps: 6, loop: true, origin: { x: 0, y: 0 } },
      walk: {
        ...walk,
        fx: [
          { x: 24, y: 9 },
          { x: 25, y: 10 },
        ],
      },
    },
    fallbacks: { '*': 'idle_a' },
    atlasUrl: 'app://characters/pixmates.maid/sprites/atlas.png',
    scale: 4,
  };
  const atlas = {
    url: FX_ATLAS_URL,
    frameSize: { w: 16, h: 16 },
    marks: {
      zzz: { frames: 4, fps: 4, loop: true, origin: { x: 0, y: 80 } },
      heart: { frames: 4, fps: 8, loop: false, origin: { x: 0, y: 96 } },
    },
    covers: { poof: { frameSize: { w: 44, h: 44 }, frames: 5, fps: 12, loop: false, origin: { x: 0, y: 160 } } },
  };
  const payload = (entries: unknown[], fx: unknown = atlas) => ({ entries, fx, animCycle: false });
  const withWalkFx = (fx: unknown) => ({ ...entry, animations: { ...entry.animations, walk: { ...walk, fx } } });

  it('accepts fx anchors (one integer frame px per frame inside frameSize), the fx atlas or none', () => {
    expect(accepts(schema, payload([entry]))).toBe(true);
    expect(accepts(schema, payload([entry], null))).toBe(true);
    expect(accepts(schema, payload([{ ...entry, animations: { idle_a: entry.animations.idle_a, walk } }]))).toBe(true);
    const corners = [
      { x: 0, y: 0 },
      { x: 47, y: 55 },
    ];
    expect(accepts(schema, payload([withWalkFx(corners)]))).toBe(true);
  });

  it('rejects fx anchors with the wrong count, outside the frame, fractional, negative or with extra keys', () => {
    for (const fx of [
      [{ x: 1, y: 1 }],
      [],
      [1, 2, 3].map((x) => ({ x, y: 1 })),
      [
        { x: 48, y: 1 },
        { x: 1, y: 1 },
      ],
      [
        { x: 1, y: 56 },
        { x: 1, y: 1 },
      ],
      [
        { x: 1.5, y: 1 },
        { x: 1, y: 1 },
      ],
      [
        { x: -1, y: 1 },
        { x: 1, y: 1 },
      ],
      [
        { x: Number.NaN, y: 1 },
        { x: 1, y: 1 },
      ],
      [
        { x: 1, y: 1, z: 0 },
        { x: 1, y: 1 },
      ],
    ]) {
      expect(accepts(schema, payload([withWalkFx(fx)])), JSON.stringify(fx)).toBe(false);
    }
  });

  it('serves character atlases only under a real pack id (no reserved host as the id)', () => {
    expect(ATLAS_URL.test('app://characters/pixmates.maid/sprites/atlas.png')).toBe(true);
    expect(ATLAS_URL.test('app://characters/fxa/sprites/atlas.png')).toBe(true);
    for (const id of [...RESERVED_PACK_IDS, '.', '..', 'Maid', '-x']) {
      const atlasUrl = `app://characters/${id}/sprites/atlas.png`;
      expect(ATLAS_URL.test(atlasUrl), id).toBe(false);
      expect(accepts(schema, payload([{ ...entry, atlasUrl }])), id).toBe(false);
    }
  });

  it('takes fallbacks keyed like the manifest (FALLBACK_KEY), nothing looser', () => {
    for (const key of ['react:*', 'walk', '*']) {
      expect(accepts(schema, payload([{ ...entry, fallbacks: { [key]: 'idle_a' } }])), key).toBe(true);
    }
    for (const key of ['Walk', 'react:', 'a b', '_x', '**']) {
      expect(accepts(schema, payload([{ ...entry, fallbacks: { [key]: 'idle_a' } }])), key).toBe(false);
    }
  });

  it('tags entries active | incoming: a known slot, at most one incoming, unique keys', () => {
    const incoming = { ...entry, key: 'pixmates.witch', slot: 'incoming' };
    expect(accepts(schema, payload([entry, incoming]))).toBe(true);
    expect(accepts(schema, payload([{ ...entry, slot: 'leaving' }]))).toBe(false);
    expect(accepts(schema, payload([{ ...entry, slot: undefined }]))).toBe(false);
    expect(accepts(schema, payload([entry, incoming, { ...incoming, key: 'pixmates.goth' }]))).toBe(false);
    expect(accepts(schema, payload([entry, { ...entry }]))).toBe(false);
  });

  it('serves the fx atlas only from its own host, with bounded marks inside the atlas', () => {
    const bad = (patch: object) => accepts(schema, payload([entry], { ...atlas, ...patch }));
    expect(bad({ url: 'app://characters/fx/sprites/fx.png' })).toBe(false);
    expect(bad({ url: 'app://fx/sprites/other.png' })).toBe(false);
    expect(bad({ url: 'https://evil.example/fx.png' })).toBe(false);
    expect(bad({ frameSize: { w: FX_LIMITS.frameMax + 1, h: 16 } })).toBe(false);
    expect(bad({ marks: { zzz: { ...atlas.marks.zzz, frames: FX_LIMITS.framesMax + 1 } } })).toBe(false);
    expect(bad({ marks: { zzz: { ...atlas.marks.zzz, origin: { x: FX_LIMITS.atlasMax - 16, y: 0 } } } })).toBe(false);
    expect(bad({ marks: { __proto__x: atlas.marks.zzz } })).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: FX_LIMITS.marksMax + 1 }, (_, i) => [`m${String(i)}`, atlas.marks.zzz]),
    );
    expect(bad({ marks: many })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);
    expect(accepts(schema, { entries: [entry], animCycle: false })).toBe(false); // fx is required (null = none)
  });

  it('carries the cover strips (D-33): bounded frame size and count, inside the atlas, never a mark name', () => {
    const bad = (covers: unknown) => accepts(schema, payload([entry], { ...atlas, covers }));
    const poof = atlas.covers.poof;
    expect(bad({})).toBe(true);
    expect(bad({ poof: { ...poof, frameSize: FX_LIMITS.coverMax } })).toBe(true);
    expect(accepts(schema, payload([entry], { ...atlas, covers: undefined }))).toBe(false); // required, may be {}
    expect(bad({ poof: { ...poof, frameSize: { w: FX_LIMITS.coverMax.w + 1, h: 44 } } })).toBe(false);
    expect(bad({ poof: { ...poof, frameSize: { w: 44, h: FX_LIMITS.coverMax.h + 1 } } })).toBe(false);
    expect(bad({ poof: { ...poof, frameSize: { w: 3, h: 44 } } })).toBe(false);
    expect(bad({ poof: { ...poof, frameSize: { w: 44.5, h: 44 } } })).toBe(false);
    expect(bad({ poof: { ...poof, frames: FX_LIMITS.framesMax + 1 } })).toBe(false);
    expect(bad({ poof: { ...poof, origin: { x: FX_LIMITS.atlasMax - 5 * 44 + 1, y: 0 } } })).toBe(false);
    expect(bad({ poof: { ...poof, origin: { x: FX_LIMITS.atlasMax - 5 * 44, y: FX_LIMITS.atlasMax - 44 } } })).toBe(
      true,
    );
    expect(bad({ poof: { ...poof, origin: { x: 0, y: FX_LIMITS.atlasMax - 43 } } })).toBe(false);
    expect(bad({ zzz: poof })).toBe(false); // a cover never shares a mark's name
    expect(bad({ poof: { ...poof, extra: 1 } })).toBe(false);
    expect(bad({ __proto__x: poof })).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: FX_LIMITS.coversMax + 1 }, (_, i) => [`c${String(i)}`, { ...poof, origin: { x: 0, y: 0 } }]),
    );
    expect(bad(many)).toBe(false);
  });
});

describe('menu:state (main → menu)', () => {
  const schema = IPC[CHANNEL.menuState].payload;
  const character = (id: string) => ({
    key: `pixmates.${id}`,
    nameKey: `character.${id}.name`,
    thumb: { url: `app://characters/pixmates.${id}/sprites/atlas.png`, rect: { x: 0, y: 0, w: 48, h: 56 } },
  });
  const state = {
    items: [
      { id: 'switch', enabled: true },
      { id: 'quiet', enabled: false, reason: 'menu.quiet.soon' },
      { id: 'settings', enabled: true },
      { id: 'hide', enabled: true },
    ],
    characters: [character('maid'), character('witch')],
    current: 'pixmates.maid',
    switching: { kind: 'none' },
    anchor: { x: 245, y: 300 },
    locale: 'uk',
  };

  it('accepts items with enabled/reason, the gallery, the current character and the switch phase', () => {
    expect(accepts(schema, state)).toBe(true);
    // The interface language (LS-04, D-61): required, a closed enum.
    expect(accepts(schema, { ...state, locale: 'en' })).toBe(true);
    for (const locale of ['de', 'en-US', '', undefined])
      expect(accepts(schema, { ...state, locale }), locale).toBe(false);
    expect(MENU_ITEMS).toEqual(['switch', 'quiet', 'settings', 'hide']);
    for (const switching of [
      { kind: 'loading', key: 'pixmates.witch' },
      { kind: 'failed', key: 'pixmates.witch' },
    ]) {
      expect(accepts(schema, { ...state, switching })).toBe(true);
    }
    const allOff = state.items.map(({ id }) => ({ id, enabled: false, reason: null }));
    expect(accepts(schema, { ...state, items: allOff })).toBe(true);
  });

  it('rejects unknown or repeated items, a reason on an enabled item and a reason outside the allow-list', () => {
    for (const items of [
      [{ id: 'pomodoro', enabled: true }],
      [
        { id: 'hide', enabled: true },
        { id: 'hide', enabled: true },
      ],
      [{ id: 'hide', enabled: true, reason: 'menu.quiet.soon' }],
      [{ id: 'quiet', enabled: false, reason: 'Quiet <b>soon</b>' }],
      [{ id: 'quiet', enabled: false }],
      [{ id: 'quiet', enabled: 'no', reason: null }],
      [{ id: 'hide', enabled: true, label: 'Hide' }],
    ]) {
      expect(accepts(schema, { ...state, items }), JSON.stringify(items)).toBe(false);
    }
  });

  it('keys the gallery by pack id only', () => {
    for (const key of BAD_PACK_KEYS) {
      const cell = { ...character('maid'), key };
      expect(accepts(schema, { ...state, characters: [cell], current: key }), key).toBe(false);
    }
  });

  it('rejects a current or switching key outside the gallery, repeated or oversize galleries, bad cells', () => {
    expect(accepts(schema, { ...state, current: 'pixmates.goth' })).toBe(false);
    expect(accepts(schema, { ...state, switching: { kind: 'loading', key: 'pixmates.goth' } })).toBe(false);
    expect(accepts(schema, { ...state, switching: { kind: 'loading' } })).toBe(false);
    expect(accepts(schema, { ...state, switching: { kind: 'none', key: 'pixmates.maid' } })).toBe(false);
    expect(accepts(schema, { ...state, switching: null })).toBe(false);
    expect(accepts(schema, { ...state, characters: [character('maid'), character('maid')] })).toBe(false);
    const big = Array.from({ length: LIMITS.menuCharactersMax + 1 }, (_, i) => ({
      ...character(`c${String(i)}`),
      nameKey: 'character.maid.name',
    }));
    expect(accepts(schema, { ...state, characters: big.slice(1), current: 'pixmates.c1' })).toBe(true);
    expect(accepts(schema, { ...state, characters: big, current: 'pixmates.c0' })).toBe(false);
    const cell = (patch: object) => ({ ...state, characters: [{ ...character('maid'), ...patch }] });
    expect(accepts(schema, cell({ nameKey: 'Maid' }))).toBe(false);
    expect(accepts(schema, cell({ nameKey: 'character.maid.trait' }))).toBe(false);
    // The name key is a message key, so the page always has a name to show (M1-31 review): a well-formed key of a
    // character the locales do not name is refused.
    expect(accepts(schema, cell({ nameKey: 'character.nobody.name' }))).toBe(false);
    for (const key of CHARACTER_NAME_KEYS) expect(isMessageKey(key)).toBe(true);
    expect(CHARACTER_NAME_KEYS).toContain('character.goth.name');
    const thumb = character('maid').thumb;
    expect(accepts(schema, cell({ thumb: { ...thumb, url: 'https://evil.example/a.png' } }))).toBe(false);
    expect(accepts(schema, cell({ thumb: { ...thumb, rect: { x: -1, y: 0, w: 48, h: 56 } } }))).toBe(false);
    expect(accepts(schema, cell({ thumb: { ...thumb, rect: { x: 0, y: 0, w: 48.5, h: 56 } } }))).toBe(false);
    const tooWide = { x: 0, y: 0, w: PACK_LIMITS.frameMax + 1, h: 56 };
    expect(accepts(schema, cell({ thumb: { ...thumb, rect: tooWide } }))).toBe(false);
    expect(
      accepts(schema, cell({ thumb: { ...thumb, rect: { x: PACK_LIMITS.textureMax, y: 0, w: 48, h: 56 } } })),
    ).toBe(false);
    expect(accepts(schema, cell({ path: 'C:\\x' }))).toBe(false);
    expect(accepts(schema, { ...state, extra: 1 })).toBe(false);
  });

  it('carries the character point inside the menu window (M1-25 placement) as whole DIP, never negative', () => {
    for (const anchor of [
      { x: -1, y: 0 },
      { x: 0.5, y: 0 },
      { x: 0, y: LIMITS.coordMax + 1 },
      { x: Number.NaN, y: 0 },
      { x: 0 },
      { x: 0, y: 0, z: 0 },
    ]) {
      expect(accepts(schema, { ...state, anchor }), JSON.stringify(anchor)).toBe(false);
    }
    expect(accepts(schema, { ...state, anchor: undefined })).toBe(false);
  });
});

describe('menu:action (menu → main union)', () => {
  const schema = IPC[CHANNEL.menuAction].request;
  it('accepts switch{key} | hide | settings | close', () => {
    for (const action of [
      { kind: 'switch', key: 'pixmates.ronin' },
      { kind: 'hide' },
      { kind: 'settings' },
      { kind: 'close' },
    ]) {
      expect(accepts(schema, action), JSON.stringify(action)).toBe(true);
    }
  });
  it('rejects unknown kinds, a switch without a valid key and extra keys', () => {
    for (const bad of [
      { kind: 'quit' },
      { kind: 'quiet' },
      { kind: 'switch' },
      { kind: 'switch', key: '' },
      { kind: 'switch', key: '../../x' },
      { kind: 'switch', key: 'x'.repeat(65) },
      { kind: 'hide', key: 'pixmates.maid' },
      { kind: 'settings', page: 'ai' },
      null,
    ]) {
      expect(accepts(schema, bad), JSON.stringify(bad)).toBe(false);
    }
    for (const key of BAD_PACK_KEYS) expect(accepts(schema, { kind: 'switch', key }), key).toBe(false);
  });
});

describe('channel directions and window roles', () => {
  it('declares each M1 channel with its direction and the only role that uses it', () => {
    expect([IPC[CHANNEL.stageInput].kind, IPC[CHANNEL.stageInput].windows]).toEqual(['send', ['stage']]);
    expect([IPC[CHANNEL.stageLoaded].kind, IPC[CHANNEL.stageLoaded].windows]).toEqual(['send', ['stage']]);
    expect([IPC[CHANNEL.stageFrameState].kind, IPC[CHANNEL.stageFrameState].windows]).toEqual(['event', ['stage']]);
    expect([IPC[CHANNEL.stageCharacters].kind, IPC[CHANNEL.stageCharacters].windows]).toEqual(['event', ['stage']]);
    expect([IPC[CHANNEL.menuState].kind, IPC[CHANNEL.menuState].windows]).toEqual(['event', ['menu']]);
    expect([IPC[CHANNEL.menuAction].kind, IPC[CHANNEL.menuAction].windows]).toEqual(['send', ['menu']]);
  });
  it('keeps the menu window off every other channel', () => {
    for (const [name, def] of Object.entries(IPC)) {
      if (!name.startsWith('menu:')) expect(def.windows, name).not.toContain('menu');
    }
  });
});
