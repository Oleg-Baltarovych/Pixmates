// Every IPC channel, declared once (SPEC §3.2, rules/ipc.md, plan M0-04): name, direction, zod schemas with size
// bounds, and the windows allowed to use it. Main validates every payload and sender against this registry;
// preloads expose one named function per channel. Names come from ./ipc-channels.ts (zod-free, for the preloads);
// IPC is keyed by them, so every name has exactly one contract.
import { z } from 'zod';
import type { FxMark } from '../core/types.ts';
import { CHARACTER_NAME_KEYS } from '../i18n/keys.ts';
import { APP_SCHEME, CHARACTERS_HOST, FX_ATLAS_URL } from './app-scheme.ts';
import { CHANNEL } from './ipc-channels.ts';
import { COORD_MAX_DIP, MOTION_LIMITS, SCALE_MAX, capFling } from './limits.ts';
import type { Motion, PathSegment } from './motion.ts';
import {
  ANIM_NAME,
  FALLBACK_KEY,
  PACK_ID,
  PACK_ID_PATTERN,
  PACK_LIMITS,
  facingSchema,
  framePoint,
  fxAnchorProblems,
  fxCoversSchema,
  fxFrameSizeSchema,
  fxMarksSchema,
  fxStripProblems,
  unitPoint,
} from './pack.ts';
import type { WindowRole } from './windows.ts';

export { CHANNEL };

/** The FX marks M1 shows (plan check (h)): exactly the core's `FxMark` (type test in tests/unit/shared/ipc.test.ts). */
export const FRAME_FX_MARKS = [
  'zzz',
  'heart',
  'sweat',
  'exclaim',
  'question',
  'smoke',
  'poof',
] as const satisfies readonly FxMark[];

export const LIMITS = {
  /** `app:ping` nonce: an opaque correlation string chosen by the renderer. */
  pingNonceMax: 64,
  versionMax: 32,
  /** Upper bound for the integer sprite scale: a sanity cap far above any real clamp (main limits the sprite to
   * MAX_HEIGHT_FRACTION of the work area for whatever frame height the pack uses). */
  scaleMax: SCALE_MAX,
  /** Characters on stage: 1 in product (D-8) plus the `incoming` one during a switch, up to 4 in the dev lineup. */
  stageCharactersMax: 4,
  atlasUrlMax: 160,
  /** |x|, |y| of every point crossing IPC, overlay DIP (= the core's input bound, `INPUT_LIMITS.coordDip`). */
  coordMax: COORD_MAX_DIP,
  /** Fling, flight, walk and time bounds, derived from content in `shared/limits.ts` (zod-free, for the stage). */
  ...MOTION_LIMITS,
  /** Marks on the character at once: each mark at most once. */
  frameFxMax: FRAME_FX_MARKS.length,
  /** Characters in the radial menu gallery (8 built-ins in v1; imports from M5). */
  menuCharactersMax: 32,
} as const;

/** Built-in atlases only come from the `app://characters` host under a real pack id (plan M-ART MA-10). */
export const ATLAS_URL = new RegExp(
  `^${APP_SCHEME}://${CHARACTERS_HOST}/${PACK_ID_PATTERN}/sprites/[a-z0-9_-]{1,64}\\.(?:png|webp)$`,
);
// The FX marks atlas has its own host, `FX_ATLAS_URL` (shared/app-scheme.ts, M1-16 security review), never under
// `app://characters`.

/** A character on stage (main → stage only): its pack id, or a dev lineup label (`A`–`D`). */
const characterKey = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
/**
 * A pack id from or for a menu / switch (renderer → main keys, M1-17 security review): `PACK_ID` (no reserved host,
 * no `.`/`..`, no `_`-led name such as `__proto__`) and no `Object.prototype` name such as `constructor`. Handlers
 * still check registry membership (M1-25, M1-30).
 */
const packKey = z
  .string()
  .regex(PACK_ID)
  .refine((key) => !Object.hasOwn(Object.prototype, key), 'prototype property name');
const animName = z.string().regex(ANIM_NAME);
/** A coordinate in overlay DIP (origin = work-area top-left). */
const coord = z.number().min(-LIMITS.coordMax).max(LIMITS.coordMax);
const speed = z.number().min(-LIMITS.speedMax).max(LIMITS.speedMax);

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const stageAnimation = z
  .object({
    frames: z.int().min(1).max(PACK_LIMITS.framesMax),
    fps: z.number().min(1).max(PACK_LIMITS.fpsMax),
    loop: z.boolean(),
    origin: z
      .object({ x: z.int().min(0).max(PACK_LIMITS.textureMax), y: z.int().min(0).max(PACK_LIMITS.textureMax) })
      .strict(),
    /** Per-animation pivot (manifest `anchor`, e.g. the sit_edge seat); the stage renderer applies it from M1. */
    anchor: unitPoint.optional(),
    /** Authored facing (manifest `facing`, ADR 010); absent = `front`. The dev cycle mirrors it (MA-33); M1 travel too. */
    facing: facingSchema.optional(),
    /**
     * FX mark anchor per frame (manifest `fx`, M1-16 contract: integer frame px in the authored facing; one per frame,
     * inside `frameSize`, checked on the character, which knows the frame). Absent = the M1-29 bbox fallback.
     */
    fx: z.array(framePoint).min(1).max(PACK_LIMITS.framesMax).optional(),
  })
  .strict();

/** `active` = on stage now (every dev lineup entry too); `incoming` = the switch target being built (M1-30). */
export const STAGE_SLOTS = ['active', 'incoming'] as const;

const stageCharacter = z
  .object({
    key: characterKey,
    slot: z.enum(STAGE_SLOTS),
    /** Dev art lineup position label, in `--art-lineup` order (dev only). */
    label: z.enum(['A', 'B', 'C', 'D']).optional(),
    frameSize: z
      .object({
        w: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
        h: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
      })
      .strict(),
    anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
    animations: z
      .record(animName, stageAnimation)
      .refine((a) => Object.keys(a).length >= 1 && Object.keys(a).length <= PACK_LIMITS.animationsMax),
    fallbacks: z
      .record(z.string().regex(FALLBACK_KEY), animName)
      .refine((f) => Object.keys(f).length <= PACK_LIMITS.fallbacksMax),
    atlasUrl: z.string().max(LIMITS.atlasUrlMax).regex(ATLAS_URL),
    scale: z.int().min(1).max(LIMITS.scaleMax),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const message of fxAnchorProblems(c.animations, c.frameSize)) ctx.addIssue({ code: 'custom', message });
  });

/** The FX atlas the stage draws marks and covers from (`resources/fx/manifest.json` without its file hashes). */
const fxAtlas = z
  .object({ url: z.literal(FX_ATLAS_URL), frameSize: fxFrameSizeSchema, marks: fxMarksSchema, covers: fxCoversSchema })
  .strict()
  .superRefine((a, ctx) => {
    for (const message of fxStripProblems(a)) ctx.addIssue({ code: 'custom', message });
  });

/**
 * stage → main input (SPEC §3.2): the core recognises the gestures; the renderer never decides behaviour. A finite
 * fling past `flingMax` is scaled down to it (`capFling`), not refused: a dropped `drag-end` would leave the core in
 * `drag` (M1-17 review). Non-finite numbers are refused (`z.number()`).
 */
const stageInput = z
  .discriminatedUnion('kind', [
    /** Cursor near the character (≤ 30 Hz, `NEAR_SAMPLES` zone, M1-28); main stamps it at receipt. */
    z.object({ kind: z.literal('pointer'), x: coord, y: coord }).strict(),
    z.object({ kind: z.literal('pointer-leave') }).strict(),
    z.object({ kind: z.literal('click') }).strict(),
    z.object({ kind: z.literal('drag-start') }).strict(),
    /** Release point (foot pivot) and fling velocity, DIP/s. */
    z.object({ kind: z.literal('drag-end'), x: coord, y: coord, vx: z.number(), vy: z.number() }).strict(),
    /** Right-click on the character; main reads the cursor point itself for the menu (`OpenMenu`). */
    z.object({ kind: z.literal('context-menu') }).strict(),
  ])
  .transform((input) => (input.kind === 'drag-end' ? { ...input, ...capFling(input.vx, input.vy) } : input));

/** One ballistic flight piece (`shared/motion.ts` `PathSegment`); physics never plans a zero-length piece. */
const pathSegment = z
  .object({
    durationMs: z.number().positive().max(LIMITS.segmentMsMax),
    x0: coord,
    y0: coord,
    vx: speed,
    vy: speed,
    gravity: z.number().min(0).max(LIMITS.gravityMax),
  })
  .strict() satisfies z.ZodType<PathSegment>;

/** `shared/motion.ts` `Motion`: how the sprite moves until the next snapshot. */
const motion = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('still'), x: coord, y: coord }).strict(),
  z
    .object({
      kind: z.literal('walk'),
      x0: coord,
      y: coord,
      dir: z.enum(['left', 'right']),
      steps: z.int().min(0).max(LIMITS.walkStepsMax),
      stepDip: z.number().positive().max(LIMITS.stepDipMax),
    })
    .strict(),
  z.object({ kind: z.literal('path'), segments: z.array(pathSegment).min(1).max(LIMITS.pathSegmentsMax) }).strict(),
]) satisfies z.ZodType<Motion>;

/** A mark on the character until `untilMs` (main's `Date.now()` clock); null = until the next snapshot or hide. */
const frameFx = z
  .object({ mark: z.enum(FRAME_FX_MARKS), untilMs: z.number().min(0).max(LIMITS.timeMax).nullable() })
  .strict();

/** The radial menu's items (UI-GUIDE §3; Pomodoro waits for M3, plan Q4 / D-27). */
export const MENU_ITEMS = ['switch', 'quiet', 'settings', 'hide'] as const;
/** Why an item is disabled, as an allow-listed i18n key: no free text crosses into the menu. */
export const MENU_REASONS = ['menu.quiet.soon'] as const;

const menuItem = z.discriminatedUnion('enabled', [
  z.object({ id: z.enum(MENU_ITEMS), enabled: z.literal(true) }).strict(),
  /** `reason` null = disabled without a note (every item while a switch runs). */
  z.object({ id: z.enum(MENU_ITEMS), enabled: z.literal(false), reason: z.enum(MENU_REASONS).nullable() }).strict(),
]);

/** A gallery cell: the character, its i18n name key, its idle thumbnail (one frame rect in its own atlas). */
const menuCharacter = z
  .object({
    key: packKey,
    /** A message key both locales carry, so the page always has a name to show (M1-31 review). */
    nameKey: z.enum(CHARACTER_NAME_KEYS),
    thumb: z
      .object({
        url: z.string().max(LIMITS.atlasUrlMax).regex(ATLAS_URL),
        rect: z
          .object({
            x: z.int().min(0).max(PACK_LIMITS.textureMax),
            y: z.int().min(0).max(PACK_LIMITS.textureMax),
            w: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
            h: z.int().min(PACK_LIMITS.frameMin).max(PACK_LIMITS.frameMax),
          })
          .strict()
          .refine((r) => r.x + r.w <= PACK_LIMITS.textureMax && r.y + r.h <= PACK_LIMITS.textureMax, 'off the atlas'),
      })
      .strict(),
  })
  .strict();

/** A switch the menu started: none, loading its pack, or the pack failed (cell ✗ + `menu.pack.failed`). */
const menuSwitching = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('loading'), key: packKey }).strict(),
  z.object({ kind: z.literal('failed'), key: packKey }).strict(),
]);

const menuState = z
  .object({
    items: z
      .array(menuItem)
      .max(MENU_ITEMS.length)
      .refine((items) => unique(items.map((item) => item.id)), 'repeated item'),
    characters: z
      .array(menuCharacter)
      .max(LIMITS.menuCharactersMax)
      .refine((cells) => unique(cells.map((cell) => cell.key)), 'repeated character'),
    current: packKey,
    switching: menuSwitching,
    /**
     * The right-click point (on the character) inside the menu window, whole DIP from its top-left (M1-25 placement):
     * the window is centred on it unless the work area clamps it, so the menu lays its arc out around this point.
     */
    anchor: z.object({ x: z.int().min(0).max(LIMITS.coordMax), y: z.int().min(0).max(LIMITS.coordMax) }).strict(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const keys = new Set(m.characters.map((cell) => cell.key));
    if (!keys.has(m.current)) ctx.addIssue({ code: 'custom', message: 'current is not in the gallery' });
    if (m.switching.kind !== 'none' && !keys.has(m.switching.key)) {
      ctx.addIssue({ code: 'custom', message: 'switch target is not in the gallery' });
    }
  });

/** menu → main: the user's choice. Main asks the core to switch, or hides, opens settings, closes the menu. */
const menuAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('switch'), key: packKey }).strict(),
  z.object({ kind: z.literal('hide') }).strict(),
  z.object({ kind: z.literal('settings') }).strict(),
  z.object({ kind: z.literal('close') }).strict(),
]);

interface InvokeChannel<Req extends z.ZodType, Res extends z.ZodType> {
  readonly kind: 'invoke';
  readonly request: Req;
  readonly response: Res;
  readonly windows: readonly WindowRole[];
}

/** Main → renderer push. Main parses its own payload before sending. */
interface EventChannel<Payload extends z.ZodType> {
  readonly kind: 'event';
  readonly payload: Payload;
  readonly windows: readonly WindowRole[];
}

interface SendChannel<Req extends z.ZodType> {
  readonly kind: 'send';
  readonly request: Req;
  readonly windows: readonly WindowRole[];
}

export const IPC = {
  /** Health check from any window: echoes the nonce with the app version. */
  [CHANNEL.ping]: {
    kind: 'invoke',
    request: z.object({ nonce: z.string().min(1).max(LIMITS.pingNonceMax) }).strict(),
    response: z
      .object({ nonce: z.string().max(LIMITS.pingNonceMax), version: z.string().max(LIMITS.versionMax) })
      .strict(),
    windows: ['stage', 'chat', 'settings'],
  },
  /** Stage alpha hit-test result: is the cursor over an opaque pixel of the character? (click-through) */
  [CHANNEL.stageHit]: {
    kind: 'send',
    request: z.object({ overOpaque: z.boolean() }).strict(),
    windows: ['stage'],
  },
  /** Pointer input on the character (SPEC §3.2 union); the core recognises startle, petting and pokes. */
  [CHANNEL.stageInput]: {
    kind: 'send',
    request: stageInput,
    windows: ['stage'],
  },
  /** The stage built (or failed to build) a character's atlas, e.g. the switch target (M1-30). */
  [CHANNEL.stageLoaded]: {
    kind: 'send',
    request: z.object({ key: packKey, ok: z.boolean() }).strict(),
    windows: ['stage'],
  },
  /**
   * What the character shows now (the core's `Show` + its live `Fx`). `sinceMs` = main's `Date.now()` at the `Show`:
   * the stage samples the motion at `now − sinceMs` (`renderer/stage/motion.ts`), so the snapshot is idempotent — a
   * reloaded stage re-applied the last one (main re-pushes it on `did-finish-load`, M1-22) resumes a walk or a flight
   * where it is instead of restarting it. `seq` grows per snapshot, so the stage can drop a stale one.
   */
  [CHANNEL.stageFrameState]: {
    kind: 'event',
    payload: z
      .object({
        seq: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
        key: characterKey,
        anim: animName,
        facing: facingSchema,
        playback: z.enum(['fwd', 'rev']),
        motion,
        sinceMs: z.number().min(0).max(LIMITS.timeMax),
        fx: z
          .array(frameFx)
          .max(LIMITS.frameFxMax)
          .refine((marks) => unique(marks.map((fx) => fx.mark)), 'repeated mark'),
        /**
         * false while the core is `hidden` (M1-26: main sets it from `behavior.kind !== 'hidden'`, one snapshot on each
         * change, whatever hid it): the stage hides the actor and stops its ticker (M1-27) and shows the next pose once
         * it is true again. The pose fields keep the last `Show` (the core emits none while hidden).
         */
        visible: z.boolean(),
        /**
         * What stands on the surface (D-32), stated by main: `anchor` = the anim's pivot (else the pack's), as
         * authored; `lowest-row` = the anim's lowest opaque row over all its frames (a seated pivot on the floor, so
         * the hanging legs rest on the work-area bottom instead of being cut off). The pivot's x stays the anchor's.
         */
        rest: z.enum(['anchor', 'lowest-row']),
      })
      .strict(),
    windows: ['stage'],
  },
  /** What to draw (replaces M0 `stage:scale`): the character(s) with atlas URL and integer scale, plus the FX atlas.
   * Re-pushed on load, size change, display change and switch. No PNG bytes cross IPC; the stage fetches the URLs.
   * Empty `entries` = no valid pack (main has logged an error): the stage draws nothing. */
  [CHANNEL.stageCharacters]: {
    kind: 'event',
    payload: z
      .object({
        entries: z
          .array(stageCharacter)
          .max(LIMITS.stageCharactersMax)
          .refine((entries) => unique(entries.map((entry) => entry.key)), 'repeated key')
          .refine(
            (entries) => entries.filter((entry) => entry.slot === 'incoming').length <= 1,
            'more than one incoming',
          ),
        /** The FX marks atlas; null = none loaded (the stage draws no marks). */
        fx: fxAtlas.nullable(),
        /** Dev: play `DEV_ANIM_CYCLE` (content/stage.ts; art lineup / --anim-cycle). */
        animCycle: z.boolean(),
      })
      .strict(),
    windows: ['stage'],
  },
  /** Radial menu contents (ADR 015): items, gallery, current character, switch phase. Pushed on open and on change. */
  [CHANNEL.menuState]: {
    kind: 'event',
    payload: menuState,
    windows: ['menu'],
  },
  /** The user's choice in the radial menu. */
  [CHANNEL.menuAction]: {
    kind: 'send',
    request: menuAction,
    windows: ['menu'],
  },
} as const satisfies Record<
  string,
  InvokeChannel<z.ZodType, z.ZodType> | SendChannel<z.ZodType> | EventChannel<z.ZodType>
>;

export type ChannelName = keyof typeof IPC;
export type StageAnimation = z.infer<typeof stageAnimation>;
export type StageInput = z.infer<typeof stageInput>;
export type InvokeChannelName = {
  [K in ChannelName]: (typeof IPC)[K]['kind'] extends 'invoke' ? K : never;
}[ChannelName];
export type SendChannelName = {
  [K in ChannelName]: (typeof IPC)[K]['kind'] extends 'send' ? K : never;
}[ChannelName];
export type EventChannelName = {
  [K in ChannelName]: (typeof IPC)[K]['kind'] extends 'event' ? K : never;
}[ChannelName];
export type PayloadOf<K extends EventChannelName> = z.infer<(typeof IPC)[K]['payload']>;

export type RequestOf<K extends InvokeChannelName | SendChannelName> = z.infer<(typeof IPC)[K]['request']>;
export type ResponseOf<K extends InvokeChannelName> = z.infer<(typeof IPC)[K]['response']>;

export const IPC_ERROR_CODES = ['invalid', 'forbidden', 'internal'] as const;
export type IpcErrorCode = (typeof IPC_ERROR_CODES)[number];

/** What crosses the boundary for every invoke: data or a code, never a stack trace. */
export type IpcResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly code: IpcErrorCode };

export function isChannelName(name: string): name is ChannelName {
  return Object.hasOwn(IPC, name);
}

export type MenuAction = z.infer<typeof menuAction>;

/** The stage window's slice: one named function per `stage` channel (M1-26). */
export interface StageApi {
  reportHit(overOpaque: boolean): void;
  sendInput(input: StageInput): void;
  /** The stage built (`ok`) or failed to build the atlas of `key` (the switch target, M1-30). */
  reportLoaded(key: string, ok: boolean): void;
  /** Subscribes to the characters to draw; returns an unsubscribe function. */
  onCharacters(listener: (payload: PayloadOf<'stage:characters'>) => void): () => void;
  /** Subscribes to what the character shows now; returns an unsubscribe function. */
  onFrameState(listener: (payload: PayloadOf<'stage:frame-state'>) => void): () => void;
}

/** The radial menu window's slice (ADR 015, M1-26). */
export interface MenuApi {
  /** Subscribes to the menu contents (pushed on open and on change); returns an unsubscribe function. */
  onState(listener: (payload: PayloadOf<'menu:state'>) => void): () => void;
  /** The user's choice. */
  act(action: MenuAction): void;
}

/** `app:ping` (every role but the menu). */
export interface PingApi {
  readonly ping: (nonce: string) => Promise<IpcResult<ResponseOf<'app:ping'>>>;
}

/**
 * The API each preload exposes as `window.pixmates`, per window role: exactly the channels `IPC` lists for that role
 * (tests/unit/preload/preload-api.test.ts). The menu has no `ping` (`app:ping` does not list it).
 */
export interface WindowApis {
  readonly stage: PingApi & { readonly stage: StageApi };
  readonly menu: { readonly menu: MenuApi };
  readonly chat: PingApi;
  readonly settings: PingApi;
}

export type StageWindowApi = WindowApis['stage'];
export type MenuWindowApi = WindowApis['menu'];
export type ChatWindowApi = WindowApis['chat'];
export type SettingsWindowApi = WindowApis['settings'];
