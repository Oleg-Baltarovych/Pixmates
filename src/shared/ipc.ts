// Every IPC channel, declared once (SPEC §3.2, rules/ipc.md, plan M0-04): name, direction, zod schemas with size
// bounds, and the windows allowed to use it. Main validates every payload and sender against this registry;
// preloads expose one named function per channel. Names come from ./ipc-channels.ts (zod-free, for the preloads);
// IPC is keyed by them, so every name has exactly one contract.
import { z } from 'zod';
import { AI_ACTION_IDS, CHAT_EMOTIONS } from '../content/ai-actions.ts';
import {
  CLEAN_RAW_FACTOR,
  DAILY_BUDGET_MIN,
  HISTORY_ROWS_MAX,
  MEMORY_FACTS,
  SAY_MAX,
  TURN_FAILURES,
  TURN_TOOLS,
  USER_MESSAGE_MAX,
} from '../content/ai.ts';
import {
  CI_NAME_MAX,
  GIT_BRANCH_MAX,
  HANDOFF_BODY_MAX,
  HANDOFF_QUEUE_MAX,
  HANDOFF_TITLE_MAX,
  MCP_SAY_MAX,
  NOTIFY_TITLE_MAX,
} from '../content/dev.ts';
import { PRESET_IDS, type PresetId } from '../content/providers.ts';
import type { NotifyLevel } from '../core/dev/signals.ts';
import type { ChatSide, FxMark } from '../core/types.ts';
import { CHARACTER_NAME_KEYS } from '../i18n/keys.ts';
import { LOCALES, type Locale } from '../i18n/locale.ts';
import { TURN_END_CODES, apiKeySchema, baseUrlSchema, destinationSchema } from './ai-worker.ts';
import { APP_SCHEME, CHARACTERS_HOST, FX_ATLAS_URL } from './app-scheme.ts';
import { TOKEN_VIAS } from './claude-code.ts';
import { TOKEN_MASK } from './dev-config.ts';
import { CHANNEL } from './ipc-channels.ts';
import { AI_WORKER_LIMITS, CODE_BLOCKS_MAX, COORD_MAX_DIP, MOTION_LIMITS, SCALE_MAX, capFling } from './limits.ts';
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
import { cleanFactText } from './text.ts';
import { cleanedText, TOOL_TRACE_STATUSES } from './tools.ts';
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
  /** A chat request id: the renderer's correlation id (a UUID fits); main keys its own turn id apart (M2-18). */
  requestIdMax: 64,
  /** A pasted key before trimming: room for surrounding whitespace; the trimmed key is ≤ `AI_WORKER_LIMITS.keyMax`. */
  pastedKeyMax: 2 * AI_WORKER_LIMITS.keyMax,
  /** A link the chat or settings asks main to open (main allow-lists the host). */
  linkMax: 2_048,
  /** Code blocks one assistant message may have a copy button for (`chat:copy{block}`). */
  codeBlocksMax: CODE_BLOCKS_MAX,
  /** Trace lines per turn; main stops tracing past it (built-in caps are far lower, `BUILTIN_TOOL_TURN_CAPS`). */
  tracesMax: 64,
  /** A provider's `retry-after` the bubble shows (`busy`), whole seconds: the worker port's bound. */
  retryAfterMaxS: AI_WORKER_LIMITS.retryAfterMaxS,
} as const;

/** Dev companion bounds (M4-16): `repo-rules.ts` `REPO_PATH_MAX` / `REPO_SLUG_MAX` (Node-free here; test). */
export const LIMITS_DEV = {
  repoPathMax: 1_024,
  repoSlugMax: 140,
  /** A masked snippet: the hooks block for 8 events is ≈ 2.2 KB. */
  snippetMax: 8_192,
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

/** The interface language (D-61): a closed enum, never a Windows language tag. */
const locale = z.enum(LOCALES);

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
    /** The interface language main uses now (D-61): the page translates with it. */
    locale,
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

// --- Chat bubble + settings AI section (M2-17; plan M2 Design → Shared; ADR 017) ---
// What the renderers may learn about keys (M2-10/11 review): the secrets `state()` and whether a key is saved
// (`hasKey`, for the current destination) — never the key, which no response or event schema has a field for.

/** The bubble's chip row (UI-GUIDE §3): two canned questions and «explain the copied text» (the only clipboard read). */
export const BUBBLE_CHIPS = ['slow', 'disk', 'explain-clipboard'] as const;
/**
 * Every chip `chat:chip` accepts: the row's, plus «Чому червоний?» (`explain-ci`, M4-16) that only the CI notice card
 * shows (M4-18); main reads the watcher's held failure for it, never anything the page sends.
 */
export const CHAT_CHIPS = [...BUBBLE_CHIPS, 'explain-ci'] as const;
/** The chat bubble's sides: the core `ChatSide` (shared must not import core values; type test). */
/** What the bubble window is showing (`chat:state.mode`, M4-17). */
export const CHAT_MODES = ['chat', 'notice'] as const;

export const CHAT_SIDE_VALUES = ['left', 'right'] as const satisfies readonly ChatSide[];
/** The presets that take an API key (`storage/secrets.ts` `keySlotOf` ≠ null; test). */
export const KEYED_PRESETS = ['haiku', 'opus', 'openai-compatible'] as const satisfies readonly PresetId[];
// One «cannot chat» rule (M2-17 review). `chat:state.status` is the only place the bubble learns whether it can start a
// turn: `enabled` (with the disclosure the next turn needs) or `disabled{reason}`. While disabled the UI blocks send and
// chips; a send that reaches main anyway (a race with a settings change) gets `turnAck{accepted: false, reason:
// 'disabled'}` and no stream. A condition main only finds once a turn is planned or running (the keys became unreadable,
// the budget is spent, the clipboard is empty, a provider failure) ends that turn's stream with `error{code}` and the
// character's template line. A missing key has no line of its own: during a turn it ends as `no-provider` (the
// `noProvider` line, «pick an AI in settings», `planTurn` provider `none`); a dedicated `noKey` moment is a
// persona-designer follow-up.
/** Why the chat cannot start a turn: no preset chosen, no key for it, keys unreadable (`safeStorage`). */
export const CHAT_DISABLED_REASONS = ['no-provider', 'no-key', 'no-secrets'] as const;
/**
 * Why main refused a `chat:send` / `chat:chip` before any turn (rate limits answer `rate-limited`, `IpcResult`):
 * a turn is running, or main's `chat:state` is `disabled` (the UI normally blocks first).
 */
export const CHAT_REFUSALS = ['turn-running', 'disabled'] as const;
/**
 * How a chat request ended without an answer, found during the turn: the worker's end codes (`TurnFailure |
 * 'aborted'`) plus the template moments `planTurn` decides in main (no provider — a missing key included, unreadable
 * keys, empty clipboard, budget). A template end carries the character's line in `say`.
 */
export const CHAT_END_CODES = [...TURN_END_CODES, 'no-provider', 'no-secrets', 'empty-clipboard', 'budget'] as const;
/** What `ai:test` can answer: a provider failure (the worker's probe), or main's own precondition (no preset — or a
 * local / custom one without model or URL —, no key, unreadable keys). */
export const AI_TEST_CODES = [...TURN_FAILURES, 'no-provider', 'no-key', 'no-secrets'] as const;
/**
 * `storage/secrets.ts` `SetKeyResult` codes (type test) plus main's `stale-destination`: the custom endpoint the user
 * saw is no longer the stored one (the key is bound to the endpoint shown, never to whatever is stored meanwhile).
 */
export const SET_KEY_CODES = [
  'invalid',
  'invalid-destination',
  'stale-destination',
  'no-slot',
  'no-secrets',
  'write-failed',
  'newer-file',
] as const;
export const CLEAR_KEY_CODES = ['write-failed', 'newer-file'] as const;
/** `ai:set` refusals: the merged settings are not a valid combination for the preset (main normalises, M2-17 review). */
export const AI_SET_CODES = ['invalid'] as const;
/** `memory:update` refusals: no such fact, another fact says the same, it looks like a secret, the DB refused. */
export const MEMORY_UPDATE_CODES = ['not-found', 'duplicate', 'secret', 'not-stored'] as const;

const empty = z.object({}).strict();
/** Settings sections a link from another window may open at (M2-23 review: the chat's «Open memory»). */
export const SETTINGS_SECTIONS = ['memory'] as const;
const settingsSection = z.enum(SETTINGS_SECTIONS);
const rowId = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const stamp = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const requestId = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(LIMITS.requestIdMax);
/** A link to open in the browser: `https:` only; main checks the host against its allow-list (`app/external.ts`). */
const link = z.url({ protocol: /^https$/ }).max(LIMITS.linkMax);
const say = z.string().min(1).max(SAY_MAX);
const modelId = z.string().min(1).max(AI_WORKER_LIMITS.modelIdMax);
const dailyTokenBudget = z.int().min(DAILY_BUDGET_MIN).max(AI_WORKER_LIMITS.tokensMax);
const memoryText = cleanedText(cleanFactText, MEMORY_FACTS.textMax);
/** Main refused the turn before it began (the stream sends nothing for it). */
const turnAck = z.discriminatedUnion('accepted', [
  z.object({ accepted: z.literal(true) }).strict(),
  z.object({ accepted: z.literal(false), reason: z.enum(CHAT_REFUSALS) }).strict(),
]);

/** chat → main: one turn of typed text (blank text is refused here; the renderer keeps send disabled). */
const chatSend = z
  .object({
    requestId,
    text: z
      .string()
      .max(USER_MESSAGE_MAX)
      .refine((text) => text.trim().length > 0, 'blank'),
  })
  .strict();

/** A trace line: `running` while main runs the tool, then its status with the time it took; `factId` = undo. */
const chatTrace = z
  .object({
    requestId,
    kind: z.literal('trace'),
    traceId: z
      .int()
      .min(0)
      .max(LIMITS.tracesMax - 1),
    /** Every tool a turn may offer (M4-16: the dev tools too; their trace names are i18n keys, UI M4-18). */
    tool: z.enum(TURN_TOOLS),
    source: z.literal('builtin'),
    state: z.enum(['running', ...TOOL_TRACE_STATUSES]),
    ms: z.int().min(0).max(AI_WORKER_LIMITS.msMax).nullable(),
    factId: rowId.nullable(),
  })
  .strict()
  .refine((t) => (t.state === 'running') === (t.ms === null), 'ms is set exactly when the call finished')
  .refine(
    (t) => t.factId === null || (t.tool === 'remember_fact' && t.state === 'ok'),
    'a fact id only on a saved fact',
  );

/**
 * main → chat, per request: `start` (the turn began), the emotion beat, `delta` chunks of `say` (a preview, coalesced
 * and capped per turn by main), tool `trace` lines, then exactly one end: `done` (the stored reply replaces the
 * preview; `messageId` null when the DB could not store it) or `error` (`say` = the character's template line, if any;
 * `retryAfterS` only for `busy`, from the provider's `retry-after`: the bubble shows the wait and never resends).
 */
const chatStream = z.discriminatedUnion('kind', [
  z.object({ requestId, kind: z.literal('start') }).strict(),
  z.object({ requestId, kind: z.literal('emotion'), emotion: z.enum(CHAT_EMOTIONS) }).strict(),
  z.object({ requestId, kind: z.literal('delta'), text: say }).strict(),
  chatTrace,
  z
    .object({
      requestId,
      kind: z.literal('done'),
      messageId: rowId.nullable(),
      say,
      emotion: z.enum(CHAT_EMOTIONS),
      action: z.enum(AI_ACTION_IDS).nullable(),
    })
    .strict(),
  z
    .object({
      requestId,
      kind: z.literal('error'),
      code: z.enum(CHAT_END_CODES),
      say: say.nullable(),
      retryAfterS: z.int().min(1).max(LIMITS.retryAfterMaxS).nullable(),
    })
    .strict()
    .refine((e) => e.retryAfterS === null || e.code === 'busy', 'retry-after only when busy'),
]);

/** A history row the bubble shows: the typed / chip text or the said reply (never data blocks, taint or tokens). */
const chatHistoryRow = z.discriminatedUnion('role', [
  z.object({ id: rowId, role: z.literal('user'), text: z.string().min(1).max(USER_MESSAGE_MAX) }).strict(),
  z.object({ id: rowId, role: z.literal('assistant'), text: say }).strict(),
]);

/**
 * main → chat: what the bubble shows around the turns (pushed on open and on change; pulled with `chat:get-state`).
 * `status` is the one «cannot chat» rule (see `CHAT_DISABLED_REASONS`): `enabled` carries the first-run disclosure for
 * the destination the next turn would go to (main compares the ack with `===`); a disabled chat has none to show.
 */
const chatState = z
  .object({
    status: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('enabled'),
          disclosure: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('none') }).strict(),
            /** `dev`: a dev feature is on, so the text names the dev data too (`chat.disclosure.dev`, `v2-dev`). */
            z.object({ kind: z.literal('needed'), destination: destinationSchema, dev: z.boolean() }).strict(),
          ]),
        })
        .strict(),
      z.object({ kind: z.literal('disabled'), reason: z.enum(CHAT_DISABLED_REASONS) }).strict(),
    ]),
    characterKey: packKey,
    nameKey: z.enum(CHARACTER_NAME_KEYS),
    side: z.enum(CHAT_SIDE_VALUES),
    /** `--compat-mode` (ADR 017 §1): the window is opaque, so the bubble fills it and draws no tail. */
    opaque: z.boolean(),
    /**
     * `chat`: the bubble is open for chatting; `notice` (M4-17): main showed it without focus for a dev notice only
     * (the page draws the latest `chat:notice` card, no composer).
     */
    mode: z.enum(CHAT_MODES),
    /**
     * Main's CI watcher holds a red run's failure now (M4-24): the newest CI card offers «Чому червоний?» only while it
     * does (a green run or a restart clears it, and a stale card stops offering what `explain-ci` cannot answer).
     */
    ciFailure: z.boolean(),
    history: z.array(chatHistoryRow).max(HISTORY_ROWS_MAX),
    /** The interface language main uses now (D-61): the bubble's own text, and the lines main fills, are in it. */
    locale,
  })
  .strict();

/**
 * settings ← main: the AI section. `keySaved` = `hasKey(preset, current destination)`; never a key. `keysLocked`: the
 * keys file is there but this version cannot use it (corrupt or newer): the page offers «Reset keys» (M2-23).
 */
const aiView = z
  .object({
    preset: z.enum(PRESET_IDS).nullable(),
    model: modelId.nullable(),
    baseUrl: baseUrlSchema.nullable(),
    dailyTokenBudget,
    secrets: z.enum(['available', 'no-secrets']),
    keysLocked: z.boolean(),
    /** The custom endpoint's destination its key is bound to (the stored base URL's origin): the page shows it and
     * sends it back with the key (`ai:set-key`). Null for any other preset. */
    keyDestination: destinationSchema.nullable(),
    keySaved: z.object({ haiku: z.boolean(), opus: z.boolean(), 'openai-compatible': z.boolean() }).strict(),
  })
  .strict();

/** settings → main: a partial change of the AI settings (at least one field). No key, no disclosure ack. */
const aiSet = z
  .object({
    preset: z.enum(PRESET_IDS).optional(),
    model: modelId.nullable().optional(),
    baseUrl: baseUrlSchema.nullable().optional(),
    dailyTokenBudget: dailyTokenBudget.optional(),
  })
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'empty change');

/** A pasted key, trimmed, then the one key schema (`apiKeySchema`, non-empty; M2-08/09 review). */
const pastedKey = z
  .string()
  .max(LIMITS.pastedKeyMax)
  .transform((key) => key.trim())
  .pipe(apiKeySchema.min(1));

/**
 * settings → main: a key for a preset's slot. The custom endpoint's key names the destination the user saw (an origin
 * as `destinationOf` gives it); main stores it only while that is still the stored endpoint (`stale-destination`
 * otherwise; M2-17 review). Cloud presets have one fixed destination, so they send none.
 */
const aiSetKey = z.discriminatedUnion('preset', [
  z.object({ preset: z.enum(['haiku', 'opus']), key: pastedKey }).strict(),
  z.object({ preset: z.literal('openai-compatible'), key: pastedKey, destination: destinationSchema }).strict(),
]);

const usageTally = z.object({ tokens: count, costMicroUsd: count, requests: count }).strict();

const memoryFact = z
  .object({
    id: rowId,
    text: z.string().min(1).max(MEMORY_FACTS.textMax),
    source: z.enum(['user', 'model']),
    createdAt: stamp,
    updatedAt: stamp,
  })
  .strict();

// --- Dev companion: chat notices + handoff cards, settings «Dev companion» (M4-16; plan M4 Design → Shared) ---
// The dev token never crosses IPC (ADR 018 §5, rules/dev.md): the snippets the page shows carry `TOKEN_MASK` (the
// contract refuses anything else after `Bearer `), and «Copy» makes main write the real snippet to the clipboard.

/** `core/dev/signals.ts` `NOTIFY_LEVELS` (shared must not import core values; type test). */
export const NOTIFY_LEVEL_VALUES = ['info', 'warn', 'error'] as const satisfies readonly NotifyLevel[];
/** `companion/handoffs.ts` `TRANSFER_CODES` (type test). */
export const HANDOFF_TRANSFER_CODES = [
  'unknown-draft',
  'queue-full',
  'secret',
  'invalid',
  'not-stored',
  'disabled',
] as const;
/** `gh` as the settings show it (`companion/git-ci.ts` `GhState`, type test). */
export const GH_STATES = ['not-installed', 'not-authed', 'ok', 'unknown'] as const;
/** Whether a dev token can be made or read (`storage/secrets.ts` `DevTokenState`, type test). */
export const DEV_TOKEN_STATES = ['available', 'no-secrets', 'locked'] as const;
/** `exec.ts` `ExecFailure` + the repo guard's `unsupported-repo` (`git-ci.ts` `RepoIssue`, type test). */
export const DEV_REPO_ISSUES = [
  'not-installed',
  'unsupported-git',
  'not-authed',
  'not-found',
  'rate-limited',
  'failed',
  'timeout',
  'too-large',
  'unsupported-repo',
] as const;
/** What the watcher or the last probe ran into (`git-ci.ts` `WatchIssue` without null, type test). */
export const DEV_WATCH_ISSUES = [...DEV_REPO_ISSUES, 'no-branch', 'invalid'] as const;
/**
 * `dev:pick-repo` refusals: `repo-pick.ts` `RepoPickCode` (type test), plus main's own: the dialog was cancelled, or a
 * dialog is already open.
 */
export const DEV_PICK_CODES = [
  ...DEV_REPO_ISSUES,
  'invalid-path',
  'not-repo',
  'no-origin',
  'not-github',
  'invalid',
  'superseded',
  'cancelled',
  'busy',
] as const;
/** `dev:confirm-repo` refusals: no pick waits (none, expired, cleared, or a later pick replaced it). */
export const DEV_CONFIRM_CODES = ['no-pending', 'superseded'] as const;
/** `dev:copy` refusals: nothing listens (both features off, port busy, no token), so there is no live config. */
export const DEV_COPY_CODES = ['not-listening'] as const;
/** «Rotate token» refusals (`companion/lifecycle.ts` `RotateResult`, type test). */
export const DEV_ROTATE_CODES = ['no-secrets', 'locked', 'write-failed'] as const;
/**
 * What «Copy» writes: the two manual configs (masked on the page; main writes the real text) and the two plugin commands
 * (constants of `shared/claude-code.ts`, no token in them; M4b).
 */
export const DEV_SNIPPETS = ['hooks', 'mcp-add', 'plugin-marketplace', 'plugin-install'] as const;
/**
 * The Claude Code connection file as the settings show it (`connection-file.ts` `ConnectionCheck`, type test):
 * `written` / `off` / `temp-profile` / `failed` from the writer, `missing` / `mismatch` only after
 * `dev:check-connection` re-read it.
 */
export const CLAUDE_CODE_FILE_STATES = ['written', 'off', 'temp-profile', 'failed', 'missing', 'mismatch'] as const;
/** Whether the listener is on the port the plugin's `.mcp.json` names (`DEV_PLUGIN_PORT`). */
export const CLAUDE_CODE_MCP_PORTS = ['default', 'other'] as const;

const port = z.int().min(1).max(0xffff);
/** A base64url character (the dev token's alphabet). */
const TOKEN_CHAR = /^[A-Za-z0-9_-]/;
/**
 * A run of base64url characters as long as a token could be (the token is 43; the real snippets' longest word is 21):
 * no token-shaped text in a masked snippet, wherever it sits (M4-24).
 */
const TOKEN_RUN = /[A-Za-z0-9_-]{32,}/;
/**
 * A masked snippet: names `TOKEN_MASK`, every `Bearer ` is followed by `TOKEN_MASK` and no token character right after
 * it, and no base64url run of 32+ characters anywhere.
 */
const maskedSnippet = z
  .string()
  .min(1)
  .max(LIMITS_DEV.snippetMax)
  .refine(
    (text) =>
      text.includes(TOKEN_MASK) &&
      !TOKEN_RUN.test(text) &&
      text
        .split('Bearer ')
        .slice(1)
        .every((rest) => rest.startsWith(TOKEN_MASK) && !TOKEN_CHAR.test(rest.slice(TOKEN_MASK.length))),
    'snippet not masked',
  );
const ciName = z.string().min(1).max(CI_NAME_MAX).nullable();
const draftId = z.uuid();
/** The tallest notice measure the page may report (a sanity bound well past any card; main clamps to its cap). */
const NOTICE_MEASURE_MAX = 4096;
const handoffTitle = z.string().min(1).max(HANDOFF_TITLE_MAX);

/**
 * main → chat (M4-17 fills it): a dev notice. `line` / `ci-red` / `handoff-taken` carry the character's line main
 * rendered (`say`, null when the line was not allowed); `ci-red` names the failed workflow / job / step (the watcher's
 * cleaned, capped text: shown as plain text); `quote` = an MCP `say` (the agent's words, never the character's);
 * `notify` = an MCP `notify`; `handoff-taken` = Claude Code took the handoff titled `title`. `welcome` (M-DIST MD-07)
 * = the first-run welcome: the character's `line.<id>.welcome` main rendered; the page adds its fixed hint rows.
 */
const chatNotice = z
  .object({
    id: requestId,
    notice: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('line'), say }).strict(),
      z
        .object({ kind: z.literal('ci-red'), say: say.nullable(), workflow: ciName, job: ciName, step: ciName })
        .strict(),
      z.object({ kind: z.literal('quote'), text: z.string().min(1).max(MCP_SAY_MAX) }).strict(),
      z
        .object({
          kind: z.literal('notify'),
          level: z.enum(NOTIFY_LEVEL_VALUES),
          title: z.string().min(1).max(NOTIFY_TITLE_MAX),
        })
        .strict(),
      z.object({ kind: z.literal('handoff-taken'), say: say.nullable(), title: handoffTitle }).strict(),
      z.object({ kind: z.literal('welcome'), say }).strict(),
    ]),
  })
  .strict();

/**
 * main → chat: a handoff card changed. Drafts (main's memory, `companion/handoffs.ts`) by `draftId`: `draft` (show the
 * editable card; `tainted` = drafted after outside data), `ready` (transferred: now the queue row `handoffId`),
 * `cancelled`, `expired`. Queue rows by `handoffId`: `taken` (Claude Code took it), `withdrawn` (from settings).
 */
const chatHandoff = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('draft'),
      draftId,
      title: handoffTitle,
      body: z.string().min(1).max(HANDOFF_BODY_MAX),
      tainted: z.boolean(),
    })
    .strict(),
  z.object({ state: z.literal('ready'), draftId, handoffId: rowId }).strict(),
  z.object({ state: z.literal('cancelled'), draftId }).strict(),
  z.object({ state: z.literal('expired'), draftId }).strict(),
  z.object({ state: z.literal('taken'), handoffId: rowId }).strict(),
  z.object({ state: z.literal('withdrawn'), handoffId: rowId }).strict(),
]);

/**
 * chat → main: «Передати» with the card's text as the user left it. Raw caps only (`CLEAN_RAW_FACTOR` × the cleaned
 * max): main re-checks it with the tool's own schema and the secret check (`invalid` / `secret` codes).
 */
const chatHandoffTransfer = z
  .object({
    draftId,
    title: z.string().max(HANDOFF_TITLE_MAX * CLEAN_RAW_FACTOR),
    body: z.string().max(HANDOFF_BODY_MAX * CLEAN_RAW_FACTOR),
  })
  .strict();

/** A picked repo as the settings show it (the folder the user chose and its GitHub slug). */
const devRepo = z
  .object({
    path: z.string().min(3).max(LIMITS_DEV.repoPathMax),
    slug: z
      .string()
      .max(LIMITS_DEV.repoSlugMax)
      .regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/u),
  })
  .strict();

/**
 * settings ← main: the «Dev companion» section (`dev:get`, `dev:status`, and every write's answer). `server` = the
 * listener; `token` = whether a token can be made or read (enabling is pointless without it); `repo.branch` = the last
 * probe's branch (absent: not probed, detached or CI off); `issue` = what the watcher or the probe ran into;
 * `lastEventAt` = the last hook / MCP event (wall ms); `snippets` masked (`no-token` while nothing listens);
 * `copyAgain` = the token was replaced or the port changed since the configs were copied; `handoffs` = the ready queue;
 * `claudeCode` (M4b) = the plugin connection: the file's state, whether the listener is on the plugin port, the last
 * event's credential (`via`) and `both` (plugin and manual config both sent within `DEV_VIA_BOTH_WINDOW_MS`). Codes only;
 * the page translates.
 */
const devView = z
  .object({
    hooks: z.boolean(),
    mcp: z.boolean(),
    ci: z.boolean(),
    notices: z.boolean(),
    /** `companion/lifecycle.ts` `CompanionStatus` (type test). */
    server: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('off') }).strict(),
      z.object({ kind: z.literal('listening'), port }).strict(),
      z.object({ kind: z.literal('port-busy') }).strict(),
      z.object({ kind: z.literal('no-secrets') }).strict(),
    ]),
    token: z.enum(DEV_TOKEN_STATES),
    gh: z.enum(GH_STATES),
    watching: z.boolean(),
    repo: devRepo
      .extend({ branch: z.string().min(1).max(GIT_BRANCH_MAX).optional() })
      .strict()
      .nullable(),
    issue: z.enum(DEV_WATCH_ISSUES).nullable(),
    lastEventAt: stamp.nullable(),
    snippets: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('no-token') }).strict(),
      z.object({ kind: z.literal('ready'), hooks: maskedSnippet, mcpAdd: maskedSnippet }).strict(),
    ]),
    copyAgain: z.boolean(),
    handoffs: z
      .array(z.object({ id: rowId, title: handoffTitle, createdAt: stamp, tainted: z.boolean() }).strict())
      .max(HANDOFF_QUEUE_MAX),
    claudeCode: z
      .object({
        file: z.enum(CLAUDE_CODE_FILE_STATES),
        mcpPort: z.enum(CLAUDE_CODE_MCP_PORTS),
        last: z
          .object({ at: stamp, via: z.enum(TOKEN_VIAS) })
          .strict()
          .nullable(),
        both: z.boolean(),
      })
      .strict(),
  })
  .strict();

/** settings → main: a partial change of the dev features (at least one). Port, repo and token have their own calls. */
const devSet = z
  .object({
    hooks: z.boolean().optional(),
    mcp: z.boolean().optional(),
    ci: z.boolean().optional(),
    notices: z.boolean().optional(),
  })
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'empty change');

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
  // --- chat (M2-17) ---
  /** Starts a turn with the typed text; the answer streams on `chat:stream` under the same request id. */
  [CHANNEL.chatSend]: { kind: 'invoke', request: chatSend, response: turnAck, windows: ['chat'] },
  /** Starts a turn from a chip; `explain-clipboard` makes main read the clipboard (only here or from the tray). */
  [CHANNEL.chatChip]: {
    kind: 'invoke',
    request: z.object({ requestId, chip: z.enum(CHAT_CHIPS) }).strict(),
    response: turnAck,
    windows: ['chat'],
  },
  /** Stops the request's turn (main aborts the worker turn; the stream ends with `error{aborted}`). */
  [CHANNEL.chatAbort]: { kind: 'send', request: z.object({ requestId }).strict(), windows: ['chat'] },
  /** Starts a new conversation (clears the history taint, M2-18). */
  [CHANNEL.chatNew]: { kind: 'send', request: empty, windows: ['chat'] },
  /** Copies a stored reply (or one of its code blocks) to the clipboard; main reads the text from the DB. */
  [CHANNEL.chatCopy]: {
    kind: 'invoke',
    request: z
      .object({
        messageId: rowId,
        block: z
          .int()
          .min(0)
          .max(LIMITS.codeBlocksMax - 1)
          .optional(),
      })
      .strict(),
    response: z.object({ copied: z.boolean() }).strict(),
    windows: ['chat'],
  },
  /** Undoes a fact `remember_fact` saved in this session (only that unedited model fact). */
  [CHANNEL.chatUndoFact]: {
    kind: 'invoke',
    request: z.object({ factId: rowId }).strict(),
    response: z.object({ undone: z.boolean() }).strict(),
    windows: ['chat'],
  },
  /**
   * The user acknowledged the disclosure shown: its destination and whether it carried the dev line (main stores it
   * only if the destination is still current; a plain ack while a dev feature is on leaves the dev text to ask).
   */
  [CHANNEL.chatPrivacyAck]: {
    kind: 'send',
    request: z.object({ destination: destinationSchema, dev: z.boolean() }).strict(),
    windows: ['chat'],
  },
  /** The bubble's close button / Esc: main hides the window and ends the chat session. */
  [CHANNEL.chatClose]: { kind: 'send', request: empty, windows: ['chat'] },
  [CHANNEL.chatStream]: { kind: 'event', payload: chatStream, windows: ['chat'] },
  [CHANNEL.chatState]: { kind: 'event', payload: chatState, windows: ['chat'] },
  /** The bubble pulls the current state (on mount); main also pushes it on `did-finish-load` and every open (M2-18). */
  [CHANNEL.chatGetState]: { kind: 'invoke', request: empty, response: chatState, windows: ['chat'] },
  /**
   * The «Settings» button on the disabled card and on the end lines that need a settings change (M2-23); `section`
   * (M2-23 review): the trace's «Open memory» asks for the memory editor.
   */
  [CHANNEL.chatOpenSettings]: {
    kind: 'send',
    request: z.object({ section: settingsSection.optional() }).strict(),
    windows: ['chat'],
  },
  /** Main → settings: bring `section` into view and focus its heading (after `chat:open-settings` with a section). */
  [CHANNEL.settingsShowSection]: {
    kind: 'event',
    payload: z.object({ section: settingsSection }).strict(),
    windows: ['settings'],
  },
  /**
   * A link in a reply or in settings (billing note, provider pages): one channel and one rate budget for both windows.
   * Main re-parses it and opens it only if the host is on its allow-list (`app/external.ts`, M2-18).
   */
  [CHANNEL.openLink]: { kind: 'send', request: z.object({ url: link }).strict(), windows: ['chat', 'settings'] },
  // --- settings, «General» (language switch LS-04, D-61) ---
  /** The interface language main uses now (the stored choice, else the Windows language). */
  [CHANNEL.settingsLocaleGet]: {
    kind: 'invoke',
    request: empty,
    response: z.object({ locale }).strict(),
    windows: ['settings'],
  },
  /** Stores the choice and applies it live (tray, chat, lines, AI reply language); answers what is now current. */
  [CHANNEL.settingsLocaleSet]: {
    kind: 'invoke',
    request: z.object({ locale }).strict(),
    response: z.object({ locale }).strict(),
    windows: ['settings'],
  },
  // --- settings, AI section (M2-17) ---
  [CHANNEL.aiGet]: { kind: 'invoke', request: empty, response: aiView, windows: ['settings'] },
  /**
   * Saves the change, normalised for the preset (main, M2-17 review), and answers the new view; `invalid` when the
   * merged settings are not a valid combination (nothing written).
   */
  [CHANNEL.aiSet]: {
    kind: 'invoke',
    request: aiSet,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), view: aiView }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(AI_SET_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /** Saves a key for the preset's slot (the custom endpoint's: for the destination shown, still the stored one). */
  [CHANNEL.aiSetKey]: {
    kind: 'invoke',
    request: aiSetKey,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(SET_KEY_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  [CHANNEL.aiClearKey]: {
    kind: 'invoke',
    request: z.object({ preset: z.enum(KEYED_PRESETS) }).strict(),
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(CLEAR_KEY_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /**
   * «Reset keys» (M2-23; the page confirms first): a keys file this version cannot use moves to `secrets.json.bak` and
   * the store starts empty; a readable one has every key removed.
   */
  [CHANNEL.aiResetKeys]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.literal('write-failed') }).strict(),
    ]),
    windows: ['settings'],
  },
  /** Checks the stored provider with a free request (Models API / `/api/tags`), never a paid completion. */
  [CHANNEL.aiTest]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(AI_TEST_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /** Today's and this month's usage (all providers), the daily limit and the measured cost per message. */
  [CHANNEL.aiUsage]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('ok'),
          day: usageTally,
          month: usageTally,
          dailyTokenBudget,
          /** null until `MEASURED_HINT_MIN_MESSAGES` replies were counted. */
          perMessage: z.object({ costMicroUsd: count, messages: count }).strict().nullable(),
        })
        .strict(),
      z.object({ kind: z.literal('unavailable') }).strict(),
    ]),
    windows: ['settings'],
  },
  [CHANNEL.memoryList]: {
    kind: 'invoke',
    request: empty,
    response: z.object({ facts: z.array(memoryFact).max(MEMORY_FACTS.storedMax) }).strict(),
    windows: ['settings'],
  },
  /** Edits a fact's text (cleaned like `remember_fact`); the fact becomes the user's. */
  [CHANNEL.memoryUpdate]: {
    kind: 'invoke',
    request: z.object({ id: rowId, text: memoryText }).strict(),
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(MEMORY_UPDATE_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  [CHANNEL.memoryDelete]: {
    kind: 'invoke',
    request: z.object({ id: rowId }).strict(),
    response: z.object({ deleted: z.boolean() }).strict(),
    windows: ['settings'],
  },
  /**
   * Deletes every fact in one statement (the UI confirms first), rows the list cannot show included; answers how many
   * rows were deleted, or `not-stored` when the DB could not be written (nothing deleted).
   */
  [CHANNEL.memoryClear]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), deleted: count }).strict(),
      z.object({ ok: z.literal(false), code: z.literal('not-stored') }).strict(),
    ]),
    windows: ['settings'],
  },
  // --- chat, dev companion (M4-16) ---
  [CHANNEL.chatNotice]: { kind: 'event', payload: chatNotice, windows: ['chat'] },
  /**
   * The notice bubble is hovered or focused (`held`), or no longer (M4-17): main keeps it shown while held and hides it
   * `NOTICE_SHOW_MS` after the release. Ignored unless main shows a notice bubble.
   */
  [CHANNEL.chatNoticeHold]: { kind: 'send', request: z.object({ held: z.boolean() }).strict(), windows: ['chat'] },
  /**
   * The notice bubble's measured height (M4-24): the card's natural height in CSS px at zoom 1 (= DIP), sent on change.
   * Main clamps it to `CHAT_NOTICE.minDip`..`maxDip` and resizes the window. Ignored unless main shows a notice bubble.
   */
  [CHANNEL.chatNoticeSize]: {
    kind: 'send',
    request: z.object({ heightDip: z.number().int().min(1).max(NOTICE_MEASURE_MAX) }).strict(),
    windows: ['chat'],
  },
  [CHANNEL.chatHandoff]: { kind: 'event', payload: chatHandoff, windows: ['chat'] },
  /** «Передати»: the draft becomes a `ready` queue row Claude Code can take (`get_handoff`). */
  [CHANNEL.chatHandoffTransfer]: {
    kind: 'invoke',
    request: chatHandoffTransfer,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), handoffId: rowId }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(HANDOFF_TRANSFER_CODES) }).strict(),
    ]),
    windows: ['chat'],
  },
  /** «Скасувати» on a draft card (main announces `cancelled`). */
  [CHANNEL.chatHandoffCancel]: { kind: 'send', request: z.object({ draftId }).strict(), windows: ['chat'] },
  // --- settings, dev companion section (M4-16; the page is M4-19) ---
  [CHANNEL.devGet]: { kind: 'invoke', request: empty, response: devView, windows: ['settings'] },
  /** Writes the features, then starts / stops the listener and the CI watcher to match; answers the new view. */
  [CHANNEL.devSet]: { kind: 'invoke', request: devSet, response: devView, windows: ['settings'] },
  /**
   * Main writes the real snippet (token included) or a plugin command to the clipboard; nothing of it comes back. The
   * plugin commands copy whether or not anything listens.
   */
  [CHANNEL.devCopy]: {
    kind: 'invoke',
    request: z.object({ snippet: z.enum(DEV_SNIPPETS) }).strict(),
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true) }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(DEV_COPY_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /** «Rotate token» (the page confirms first): the configs must be copied again (`copyAgain`). */
  [CHANNEL.devRotateToken]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), view: devView }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(DEV_ROTATE_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /** «New port»: a fresh port and a fresh token (ADR 018: the old token may have reached whoever held the port). */
  [CHANNEL.devNewPort]: { kind: 'invoke', request: empty, response: devView, windows: ['settings'] },
  /**
   * «Pick repo»: main opens the folder dialog (parented to the settings window) and resolves the folder's GitHub slug.
   * Nothing is stored: the answer is shown to the user, and only `dev:confirm-repo` stores that pick (main holds it;
   * the page never sends a path or a slug).
   */
  [CHANNEL.devPickRepo]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), repo: devRepo }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(DEV_PICK_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  /** The user confirmed the slug shown: main stores the pick it holds and syncs the watcher. */
  [CHANNEL.devConfirmRepo]: {
    kind: 'invoke',
    request: empty,
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), view: devView }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(DEV_CONFIRM_CODES) }).strict(),
    ]),
    windows: ['settings'],
  },
  [CHANNEL.devClearRepo]: { kind: 'invoke', request: empty, response: devView, windows: ['settings'] },
  /** `gh auth status` now (the page's «Check again»). */
  [CHANNEL.devCheckGh]: { kind: 'invoke', request: empty, response: devView, windows: ['settings'] },
  /**
   * «Перевірити з'єднання» (M4b): main re-reads the connection file and compares it with the live plugin config (port,
   * pid, features, token digest); the view's `claudeCode.file` says what it found. Nothing of the file comes back.
   */
  [CHANNEL.devCheckConnection]: { kind: 'invoke', request: empty, response: devView, windows: ['settings'] },
  /** main → settings: the section changed (listener, watcher, last event, queue); coalesced, only on a change. */
  [CHANNEL.devStatus]: { kind: 'event', payload: devView, windows: ['settings'] },
  /** Withdraws a ready handoff before Claude Code takes it. */
  [CHANNEL.handoffWithdraw]: {
    kind: 'invoke',
    request: z.object({ id: rowId }).strict(),
    response: z.object({ withdrawn: z.boolean() }).strict(),
    windows: ['settings'],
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

/** `rate-limited`: the channel's rate limit refused the call (`RouteOptions.rate`, M2-17). */
export const IPC_ERROR_CODES = ['invalid', 'forbidden', 'internal', 'rate-limited'] as const;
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

type Invoke<K extends InvokeChannelName> = Promise<IpcResult<ResponseOf<K>>>;
export type ChatChip = (typeof CHAT_CHIPS)[number];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type KeyedPreset = (typeof KEYED_PRESETS)[number];
export type AiSettingsChange = RequestOf<'ai:set'>;
/** What the settings page passes to `setKey` (the key before trimming; main's parse trims it). */
export type AiSetKeyRequest = z.input<typeof aiSetKey>;
export type ChatState = z.infer<typeof chatState>;
export type UsageTally = z.infer<typeof usageTally>;
export type BubbleChip = (typeof BUBBLE_CHIPS)[number];
export type DevView = z.infer<typeof devView>;
export type DevChange = RequestOf<'dev:set'>;
export type DevSnippet = (typeof DEV_SNIPPETS)[number];
export type ChatHandoffEvent = PayloadOf<'chat:handoff'>;
export type ChatNotice = PayloadOf<'chat:notice'>['notice'];
export type ChatMode = (typeof CHAT_MODES)[number];

/** The chat bubble's slice (M2-17, ADR 017): one named function per `chat` channel. */
export interface ChatApi {
  /** Starts a turn; the answer streams on `onStream` under `requestId`. */
  sendMessage(requestId: string, text: string): Invoke<'chat:send'>;
  chip(requestId: string, chip: ChatChip): Invoke<'chat:chip'>;
  abort(requestId: string): void;
  newChat(): void;
  /** Copies a stored reply, or its code block `block`, to the clipboard (main writes it). */
  copy(messageId: number, block?: number): Invoke<'chat:copy'>;
  undoFact(factId: number): Invoke<'chat:undo-fact'>;
  /** Acknowledges the disclosure shown for `destination` (`dev`: it carried the dev line). */
  ackPrivacy(destination: string, dev: boolean): void;
  /** `app:open-link` (shared with settings). */
  openLink(url: string): void;
  close(): void;
  /** Pulls the current `chat:state` (the same payload `onState` delivers). */
  getState(): Invoke<'chat:get-state'>;
  /** `chat:open-settings`: main opens or focuses the settings window (at `section` when given). */
  openSettings(section?: SettingsSection): void;
  onStream(listener: (payload: PayloadOf<'chat:stream'>) => void): () => void;
  onState(listener: (payload: PayloadOf<'chat:state'>) => void): () => void;
  /** «Передати» with the card's text (main re-checks it). */
  transferHandoff(draftId: string, title: string, body: string): Invoke<'chat:handoff-transfer'>;
  cancelHandoff(draftId: string): void;
  onNotice(listener: (payload: PayloadOf<'chat:notice'>) => void): () => void;
  /** The notice bubble is hovered / focused (`true`) or released (`false`); sent on change only. */
  noticeHold(held: boolean): void;
  /** The notice bubble's measured height (DIP); main clamps it and fits the window. */
  noticeSize(heightDip: number): void;
  onHandoff(listener: (payload: PayloadOf<'chat:handoff'>) => void): () => void;
}

/** The settings window's slice (M2-17; the AI section and the memory editor, M2-23). */
export interface SettingsApi {
  /** `settings:locale-get`: the interface language now (D-61). */
  getLocale(): Invoke<'settings:locale-get'>;
  /** `settings:locale-set`: switch the interface language; answers the locale now current. */
  setLocale(locale: Locale): Invoke<'settings:locale-set'>;
  getAi(): Invoke<'ai:get'>;
  setAi(change: AiSettingsChange): Invoke<'ai:set'>;
  /** Write-only: the answer says whether it was saved, never echoes the key. */
  setKey(request: AiSetKeyRequest): Invoke<'ai:set-key'>;
  clearKey(preset: KeyedPreset): Invoke<'ai:clear-key'>;
  /** «Reset keys» after the user confirmed. */
  resetKeys(): Invoke<'ai:reset-keys'>;
  testProvider(): Invoke<'ai:test'>;
  usage(): Invoke<'ai:usage'>;
  listMemory(): Invoke<'memory:list'>;
  updateMemory(id: number, text: string): Invoke<'memory:update'>;
  deleteMemory(id: number): Invoke<'memory:delete'>;
  clearMemory(): Invoke<'memory:clear'>;
  /** `app:open-link` (shared with the chat). */
  openLink(url: string): void;
  /** `settings:show-section`: main asks to bring a section into view (a link from the chat). */
  onShowSection(listener: (payload: PayloadOf<'settings:show-section'>) => void): () => void;
  // Dev companion (M4-16): the token never comes back; «Copy» makes main write the clipboard.
  getDev(): Invoke<'dev:get'>;
  setDev(change: DevChange): Invoke<'dev:set'>;
  copySnippet(snippet: DevSnippet): Invoke<'dev:copy'>;
  rotateToken(): Invoke<'dev:rotate-token'>;
  newPort(): Invoke<'dev:new-port'>;
  pickRepo(): Invoke<'dev:pick-repo'>;
  confirmRepo(): Invoke<'dev:confirm-repo'>;
  clearRepo(): Invoke<'dev:clear-repo'>;
  checkGh(): Invoke<'dev:check-gh'>;
  checkConnection(): Invoke<'dev:check-connection'>;
  withdrawHandoff(id: number): Invoke<'handoff:withdraw'>;
  onDevStatus(listener: (payload: PayloadOf<'dev:status'>) => void): () => void;
}

/**
 * The API each preload exposes as `window.pixmates`, per window role: exactly the channels `IPC` lists for that role
 * (tests/unit/preload/preload-api.test.ts). The menu has no `ping` (`app:ping` does not list it).
 */
export interface WindowApis {
  readonly stage: PingApi & { readonly stage: StageApi };
  readonly menu: { readonly menu: MenuApi };
  readonly chat: PingApi & { readonly chat: ChatApi };
  readonly settings: PingApi & { readonly settings: SettingsApi };
}

export type StageWindowApi = WindowApis['stage'];
export type MenuWindowApi = WindowApis['menu'];
export type ChatWindowApi = WindowApis['chat'];
export type SettingsWindowApi = WindowApis['settings'];
