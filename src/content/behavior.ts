// Behaviour numbers (SPEC §4, plan M1 Content). Data only; the core reads them, never hard-codes them.
import type { AnimName, CoverMark, CursorReaction, FxMark, Interrupt, QuietHours, ReactionKey } from '../core/types.ts';
import { COORD_MAX_DIP } from '../shared/limits.ts';

/**
 * SPEC §4.1 priority table, the rows M1 builds (plan M1 Design → Priorities). Higher interrupts lower; drag beats
 * everything, a fling's own fall and landing included (`core/behavior/priorities.ts`).
 */
export const PRIORITY = {
  drag: 100,
  hidden: 95,
  switch: 92,
  /** The chat bubble is open (plan M2 Design → Core → Engine): above the menu, so cursor reactions and the menu wait. */
  chat: 62,
  menu: 60,
  cursor: 55,
  sleep: 40,
  activity: 10,
} as const satisfies Record<Interrupt, number>;

/**
 * How long a queued reaction stays worth playing (`core/behavior/throttle.ts` `dequeue`). 3 s ≈ a menu glance or a
 * switch transition: a poke that waited longer no longer reads as an answer to what the user just did.
 */
export const PENDING_MAX_AGE_MS = 3_000;

/**
 * Cursor reactions are user-initiated and silent (animation + FX, no line), so they cool down in seconds, not the
 * 30-min reaction default (SPEC §4.1, D-27 / plan F4). Counted from the last fire (`core/behavior/throttle.ts`).
 * Startle is the longest: being made to jump reads as spam soonest. `holdMs` = how long the reaction shows
 * (startle: its 5-frame anim + a held beat; petted: two loops; poked: two `happy` loops); `fx` = the mark above it.
 * `poked.holdMs ≥ poked.cooldownMs` on purpose: a poke clicked during a poke waits in the queue and is cooled down by
 * the time the first ends, so fast clicking reaches the burst (`POKE`, `POKE_BURST_SHOW`). Gesture thresholds live in
 * `content/cursor.ts`. Starting numbers; persona-designer tunes them.
 */
export const CURSOR_REACTIONS = {
  startle: { cooldownMs: 10_000, holdMs: 1_000, fx: 'exclaim' },
  petted: { cooldownMs: 6_000, holdMs: 2_000, fx: 'heart' },
  poked: { cooldownMs: 1_500, holdMs: 1_500, fx: null },
} as const satisfies Record<
  CursorReaction,
  { readonly cooldownMs: number; readonly holdMs: number; readonly fx: FxMark | null }
>;

/** A poke that completes a burst (`POKE` in `content/cursor.ts`) shows `pokeBurst` (worried) this long, sweating. */
export const POKE_BURST_SHOW = { holdMs: 2_000, fx: 'sweat' } as const satisfies {
  readonly holdMs: number;
  readonly fx: FxMark | null;
};

/**
 * User idle that sends the character to sleep (SPEC §4.1 row 40: «за замовч. 5 хв»), compared with `≥` against the
 * `user-idle` report (main polls `powerMonitor.getSystemIdleTime`, M1-21).
 */
export const USER_IDLE_SLEEP_MS = 5 * 60_000;

/** What sleep shows: the pack's `sleep` animation (base idle if it has none) with a Zzz above it for as long as it lasts. */
export const SLEEP_SHOW = { anim: 'sleep', fx: 'zzz' } as const satisfies {
  readonly anim: AnimName;
  readonly fx: FxMark;
};

/**
 * Character switch (SPEC §4.4, D-8). The old character walks off past the nearest side of the stage when that walk
 * (whole strides until the whole frame is off, at the foot-planted `WALK_TRAVEL` speed, the turn before it not counted)
 * takes ≤ `SWITCH_WALK_MAX_MS`; otherwise it vanishes in a poof. The new one walks back in the same way or poofs in.
 * 3 000 ms per half (D-29, SPEC §4.4 «до 3 с»): 60 art px at 20 art px/s, so a pivot ≤ 36 art px from the side
 * walks off (the frame's far half must clear it too): on the floor (pivot ≥ 24 art px in) the last 12 art px of the
 * walk span, on a window top that runs to the side its last 36; owner checks it on screen at M1-33 (fallback: a lower
 * number, or always poof).
 */
export const SWITCH_WALK_MAX_MS = 3_000;

/**
 * How long the new pack may take to load (`LoadCharacter` → `character-loaded`) before the switch is dropped and the
 * current character stays (SPEC §4.4). The old one only leaves once the new pack is loaded, so a slow load never
 * leaves the stage empty; a local atlas loads in ≪ 1 s.
 */
export const SWITCH_LOAD_TIMEOUT_MS = 3_000;

/**
 * "Next character" hotkey (M1-23 security review): Windows repeats a held global shortcut (Chromium registers it
 * without `MOD_NOREPEAT`), so a press counts only after this long without one. Longer than the longest Windows
 * keyboard repeat delay (~1 s), so holding the keys switches once; a switch takes seconds anyway (D-29).
 */
export const HOTKEY_REPEAT_QUIET_MS = 1_200;

/**
 * A poof (D-33, SPEC §4.4): one `poof` cover cloud (`COVER_PLAY`, 5 frames at 12 fps) over the spot; the switch
 * commits at `swapMs` from its start — 1.5 frames, mid cover frame 1, so the old character is never seen once the
 * cloud is opaque and the new one never before — and the arrival ends with the cloud at `coverMs` (5 frames, ceil).
 */
export const SWITCH_POOF = { fx: 'poof', swapMs: 125, coverMs: 417 } as const satisfies {
  readonly fx: CoverMark;
  readonly swapMs: number;
  readonly coverMs: number;
};

/**
 * The least room (ms) between the swap and either edge of the opaque cover frames (D-33): main's wake timer may run a
 * tick late and the stage receives the commit push a little after the cloud's start push.
 */
export const COVER_SWAP_MARGIN_MS = 30;

/** Per-reaction cooldowns the throttle reads; M3/M4 reactions join with the 30-min default (SPEC §4.1). */
export const REACTION_COOLDOWN_MS = {
  startle: CURSOR_REACTIONS.startle.cooldownMs,
  petted: CURSOR_REACTIONS.petted.cooldownMs,
  poked: CURSOR_REACTIONS.poked.cooldownMs,
} as const satisfies Record<ReactionKey, number>;

/**
 * Global anti-spam (SPEC §4.1): at most one unsolicited line per `lineGapMs`; quiet hours default to none (the user
 * sets them in M5 settings, SPEC §9).
 */
export const THROTTLE: { readonly lineGapMs: number; readonly quietHours: QuietHours | null } = {
  lineGapMs: 10 * 60_000,
  quietHours: null,
};

/**
 * Sanity bounds on what main hands the core (rules/core.md: invalid input → unchanged state + `Rejected`). They
 * reject broken data, not unusual data: a fast fling is clamped by physics, not refused here.
 */
export const INPUT_LIMITS = {
  /** |x|, |y| of any point or work-area side, DIP (plan M1 IPC `drag-end` bound; one value with `shared/ipc.ts`). */
  coordDip: COORD_MAX_DIP,
  /** Windows per world snapshot (SPEC §4.2, ADR 014). */
  windows: 64,
  /** Smallest window side, DIP (SPEC §4.2: ≥ 1 px). */
  windowMinDip: 1,
  /** Local time offsets run UTC−12:00 … UTC+14:00; the bound is the larger magnitude. */
  tzOffsetMin: 14 * 60,
} as const;

/**
 * After a wake from sleep or hidden, desktop sensing was off (SPEC §4.2), so the windows the core knows may be stale:
 * the next activity pick waits for the first `world` snapshot (main takes one at once when sensing turns back on,
 * M1-20), at most this long, then picks anyway (plan M1-14). Long enough for one enumeration round trip, short enough
 * that nobody sees a pause.
 */
export const WAKE_WORLD_WAIT_MS = 1_000;

/**
 * Safety bound on the deadline transitions the engine runs within one step (a walk's arrival → reversed turn → idle →
 * pick is the longest chain M1 has, 3–4). Never reached; if it were, the engine returns `now + ENGINE_RETRY_MS` and
 * the next tick carries on with the chain.
 */
export const ENGINE_CHAIN_MAX = 16;

/** The engine's retry delay when a due chain hit `ENGINE_CHAIN_MAX` (one 10 Hz tick): never a hot timer loop. */
export const ENGINE_RETRY_MS = 100;

/**
 * Main's wake timer (SPEC §4.1, D-27 F2: «не частіше 10 Hz»): it fires at most once per this gap. A deadline closer to
 * the previous fire waits until the gap has passed; the engine catches up whatever came due meanwhile.
 */
export const WAKE_MIN_GAP_MS = 100;

/**
 * How early main's wake timer may fire and still count as early (one Windows timer tick, 15.6 ms): the rest is
 * waited out. A deadline still further off when the timer fires means the wall clock stepped back, and the core is
 * stepped at once so it re-bases its deadlines (it would otherwise sleep through the whole step).
 */
export const WAKE_EARLY_FIRE_MS = 16;
