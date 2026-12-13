// Stage numbers (SPEC v1.4 §3.3, owner decision D-10). Tuned by the owner by eye; logic never hard-codes them.
import type { ActivityId, CoverMark, HeadMark, Layer } from '../core/types.ts';
import type { BUILTIN_PREFIX, Facing } from '../shared/pack.ts';

/**
 * Size presets as target on-screen height in DIP (M ≈ 3 cm on a 15.6" 1080p laptop at 125 %). ADR 012: with
 * `scaleRef` 48, S ×3 / M ×4 / L ×5 at 1080p / 125 % and ×2 / ×3 / ×4 at 100 %.
 */
export const SIZE_PRESETS_DIP = { s: 96, m: 136, l: 176 } as const;
export type SizePreset = keyof typeof SIZE_PRESETS_DIP;
export const DEFAULT_SIZE_PRESET: SizePreset = 'm';

/** Layer modes (D-9): above every window, or on the desktop only (floor only, no window surfaces). */
export const LAYERS = ['on-top', 'desktop'] as const satisfies readonly Layer[];
export const DEFAULT_LAYER: Layer = 'on-top';

/** The character never grows taller than this share of the work-area height (ADR 012). */
export const MAX_HEIGHT_FRACTION = 0.25;

/** Smallest integer physical scale: one art pixel is at least 2×2 device pixels. */
export const MIN_SCALE = 2;

/** Pointer travel (DIP) below which a press-release is a click, not a drag. */
export const CLICK_SLOP_DIP = 4;

/**
 * Fling velocity at the release (M1-28, rules/render.md): the pointer's travel over the last `windowMs` of the drag
 * (oldest to newest point inside it), zero when that span is under `minSpanMs` (two moves a few ms apart are a
 * twitch, not a throw; 20 ms ≈ three 125 Hz mouse reports) or nothing moved in the window (held still, then let go).
 */
export const FLING = { windowMs: 100, minSpanMs: 20 } as const;

/**
 * A drag with no pointer event for this long ends by itself (M1-28): a `drag-end` at the last point with zero fling,
 * so a lost `pointerup` (capture lost without `lostpointercapture`, the window losing input) never leaves the core in
 * `drag`. 30 s of holding the button perfectly still is far past any real hold.
 */
export const DRAG_STALL_MS = 30_000;

/** Stage ticker cap while dragging or flying; otherwise the ticker is stopped and frames render on demand. */
export const DRAG_FPS = 60;

/**
 * Frame-rate budget of the stage's frame timer (SPEC §3.3, plan M1 acceptance 6): an animation plays at its authored
 * fps but never above `max`; `byAnim` caps single animations lower (sleep ≤ 2 fps). `byAnim` is keyed on the exact
 * resolved animation name: the cap covers `sleep` only, not a variant such as `sleep_b` (add its own key if one is
 * authored). `max` is never below `WALK_TRAVEL.fps` and `walk` has no cap: strides are locked to its frames (ADR 010).
 */
export const STAGE_FPS: { readonly max: number; readonly byAnim: Readonly<Record<string, number>> } = {
  max: 12,
  byAnim: { sleep: 2 },
};

/**
 * Where each FX mark's centre px (8, 8 of its 16² frame) sits from the animation's `fx` anchor, art px, authored
 * facing (x mirrors with a mirrored frame; the mark is never flipped). The values the art review placed the marks
 * with on the rig (`pnpm sprites:sheet --fx`, MA-26; re-placed in the M1-29 art review): sweat at the temple, heart / «?» / «!» just above, the Zzz up
 * and to the side, the switch puff beside and above the head, clear of the eye and cheek (plan M1-29). Art round 2: the
 * overhead marks (heart / «?» / «!» / Zzz) float up and to the right of the head-top anchor, clear of the tallest head
 * accessories (maid horn tip, kitsune ear, witch hat) by ≥ 1 transparent art px on every frame of every built-in pack;
 * the same offsets apply to an imported pack's fallback anchor (top-centre of the opaque bbox). The Zzz may reach 1 px
 * past the frame's right edge (sleep is front-only, never mirrored; marks are not clipped to the actor).
 */
export const FX_MARK_OFFSET_ART = {
  sweat: { x: 3, y: 7 },
  heart: { x: 10, y: -6 },
  question: { x: 10, y: -6 },
  exclaim: { x: 10, y: -6 },
  zzz: { x: 15, y: -7 },
  smoke: { x: 9, y: -5 },
} as const satisfies Readonly<Record<HeadMark, { readonly x: number; readonly y: number }>>;

/**
 * Where each cover's centre px (`floor(w / 2)`, `floor(h / 2)` of its frame) sits from the character's foot pivot, art
 * px (D-33, ART-BIBLE §11.6). Never mirrored: the cloud is symmetric enough and covers the body box either way. Set
 * by the art step so frames 1–2 hide every idle px of every built-in pack (tests/unit/art/fx-cover.test.ts).
 */
export const FX_COVER_OFFSET_ART = {
  // The 48 × 56 poof frame sits exactly on the character frame: its centre (24, 28) is 28 px above the pivot.
  poof: { x: 0, y: -28 },
} as const satisfies Readonly<Record<CoverMark, { readonly x: number; readonly y: number }>>;

/** Stage placement in DIP: first spot from the overlay's right edge, gap between lineup actors, label above the head. */
export const STAGE_LAYOUT_DIP = { rightMargin: 64, lineupGap: 40, labelGap: 8 } as const;

/** The character shown when none is chosen (`--character=pixmates.<id>` picks another, MA-30). */
export const DEFAULT_CHARACTER = 'pixmates.maid' satisfies `${typeof BUILTIN_PREFIX}${string}`;

/**
 * Frame width of every built-in pack, in art px (ADR 012: 48 × 56, manifests `frame.w`; axis at x = 24). Half of it
 * keeps the whole sprite on screen while walking the floor.
 */
export const SPRITE_FRAME_WIDTH_ART = 48;

/**
 * Frame height of every built-in pack, in art px (ADR 012: 48 × 56, manifests `frame.h`). The headroom an edge needs
 * is this whole 56-px frame height, FX rows above the head included, so a bubble or mark never clips at the top.
 */
export const SPRITE_FRAME_HEIGHT_ART = 56;

/**
 * M1 travel speed, matched to the q34 `walk` so the planted foot never skates (art round MA-27c-1, ADR 010): the stance
 * foot slides back `pxPerFrame` native px per frame at `fps`, so the sprite moves `pxPerSecond` native px/s (× the
 * integer sprite scale on screen).
 */
export const WALK_TRAVEL = { pxPerFrame: 2, fps: 10, pxPerSecond: 20 } as const;

/**
 * The built-in `turn` (front ↔ q34, ADR 010): 2 frames at 10 fps, played forward before travel and reversed after it.
 * The core times the turn from these (it never sees manifests); a rig test keeps them equal to the authored anim.
 */
export const TURN_PLAY = { frames: 2, fps: 10 } as const;

/** The built-in `land` (4 frames at 10 fps, once). The core times a landing from it; a rig test keeps it equal. */
export const LAND_PLAY = { frames: 4, fps: 10 } as const;

/**
 * The built-in switch cover `poof` (D-33): 5 frames at 12 fps (the stage cap), once. Frames `coverFrom` up to (not
 * including) `coverTo` are opaque over the whole body, so the swap happens under them (`SWITCH_POOF.swapMs`). The core
 * times the poof from these; tests/unit/art/fx-cover.test.ts keeps them equal to the built `covers.poof`.
 */
export const COVER_PLAY = { frames: 5, fps: 12, coverFrom: 1, coverTo: 3 } as const;

/**
 * The first-run welcome (plan M-DIST Design → First-run experience (a), (b), (h); `core/welcome.ts`): once the character
 * has been on stage and settled for `delayMs` (counted again after each landing / wake / show), it plays the shared
 * `wave` activity front-facing for `holdMs` (two loops of the 8-frame wave at 8 fps) with the welcome notice. Every
 * built-in pack has `wave`; one without it waves with its base idle. It ignores quiet hours and the unsolicited-line
 * limit and opens no line gap: it is the one-time answer to the first launch, not an unsolicited line.
 */
export const WELCOME = { delayMs: 4_000, holdMs: 2_000, activity: 'wave', anim: 'wave' } as const satisfies {
  readonly delayMs: number;
  readonly holdMs: number;
  readonly activity: ActivityId;
  readonly anim: string;
};

/**
 * How far (art px) the walking foot pivot stays inside a surface's ends: the walk's feet stand 8 art px apart, so 6
 * keeps both on a window edge. The sprite itself may overhang the end (plan M1-07, ≤ 12).
 */
export const WALK_EDGE_INSET_ART = 6;

/** One step of the dev cycle: play `anim` for `loops` loops (a non-looping anim counts held ticks on its last frame). */
export interface DevCycleStep {
  readonly anim: string;
  readonly loops: number;
  /** Screen direction for a sided (q34) animation; the stage mirrors when it differs from the authored `facing`. */
  readonly face?: Exclude<Facing, 'front'>;
}

/**
 * Dev cycle (`--art-lineup` / `--anim-cycle`, plan MA-33 travel preview), in place: idle, turn, walk right, walk
 * mirrored left, happy. `turn` is 2 frames at 10 fps; 3 counts hold its last frame ≈ 0.2 s more.
 */
export const DEV_ANIM_CYCLE: readonly DevCycleStep[] = [
  { anim: 'idle_a', loops: 3 },
  { anim: 'turn', loops: 3, face: 'right' },
  { anim: 'walk', loops: 2, face: 'right' },
  { anim: 'walk', loops: 2, face: 'left' },
  { anim: 'happy', loops: 1 },
];
