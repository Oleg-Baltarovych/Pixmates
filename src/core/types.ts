// Core data shapes (ADR 002, plan M1 Design → Core, SPEC §4). Plain, serialisable data: no classes, no functions,
// no platform types, so a replay log is byte-identical. Every state, event and effect is a discriminated union.
// Units: overlay DIP (the overlay is the work area, origin at its top-left), `x` = foot pivot, `y` = surface top,
// time = ms (`now` as given by main).
import type { Direction, Motion, PathSegment } from '../shared/motion.ts';
import type { Facing } from '../shared/pack.ts';
import type { SharedActivityId } from '../content/activities.ts';
import type { AiActionId } from '../content/ai-actions.ts';
import type { OwnActivityId } from '../content/characters/index.ts';
import type { DevReactionKey } from '../content/dev.ts';
import type { DevSignal, Notice, RunId, SlotId } from './dev/signals.ts';

export type { Direction, Motion, PathSegment };

/** Seeded RNG state (uint32). Lives in CoreState so a replay with the same seed is identical. */
export type RngState = number;

/** Pack id (`pixmates.maid`). */
export type CharacterId = string;
/** Animation name from the pack manifest (`idle_a`, `walk`, `react:wave`). */
export type AnimName = string;
/** Activity ids: the M1 shared set (`content/activities.ts`) plus each built-in character's own (`content/characters/`, M1-15). */
export type ActivityId = SharedActivityId | OwnActivityId;
/** Opaque window id minted by main; HWNDs never reach the core (ADR 014). */
export type WindowId = string;

export interface Size {
  readonly width: number;
  readonly height: number;
}
export interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

/** A visible top-level window, in overlay DIP (may extend past the overlay). */
export interface DesktopWindow {
  readonly id: WindowId;
  readonly rect: Rect;
}

/** D-9: «поверх усіх вікон» or «лише на робочому столі» (floor only). */
export type Layer = 'on-top' | 'desktop';

/** What main senses about the desktop, as one snapshot (`world` event). */
export interface World {
  readonly workArea: Size;
  /** Front to back (z-order). */
  readonly windows: readonly DesktopWindow[];
  /** Integer sprite scale: device px per art px (D-10). */
  readonly scale: number;
  /** Display scale factor (1, 1.25, …). */
  readonly scaleFactor: number;
  readonly layer: Layer;
  /** Local time = UTC + this, for time-of-day activity conditions. */
  readonly tzOffsetMin: number;
}

/** A character as main hands it over: its id and the animations its pack has. */
export interface CharacterSpec {
  readonly id: CharacterId;
  readonly anims: readonly AnimName[];
}

/** The active character as the core sees it: a checked spec plus its base idle, derived once (`toCharacterRef`). */
export interface CharacterRef extends CharacterSpec {
  readonly idle: AnimName;
}

/** Where the character stands. M1b adds `window_side` and `screen_edge` (SPEC §4.2). */
export type Surface =
  | { readonly kind: 'floor' }
  | {
      readonly kind: 'window_top';
      readonly id: WindowId;
      readonly left: number;
      readonly right: number;
      readonly y: number;
    };

/**
 * The last settled spot. While dragged, the live point comes from the input. While falling, `pos` is the planned
 * landing spot and the live point comes from the fall path; every world change during a fall must go through
 * `replanFlight` (core/physics.ts), or the planned landing goes stale.
 * Engine invariant (M1-06/08/14): when the window under `surface` vanishes (a `world` without its id, a drag
 * included), the engine clears or re-homes `surface` before using it; a stale `window_top` is never kept.
 */
export interface Placement {
  readonly surface: Surface;
  readonly x: number;
  readonly y: number;
}

/** SPEC §4.5: 0–100 each, per character; drifts back to neutral analytically from `updatedAt`. */
export interface MoodState {
  readonly mood: number;
  readonly affinity: number;
  readonly updatedAt: number;
}

/** User-initiated, silent cursor reactions (SPEC §4.1/4.3, D-27: second-scale cooldowns). */
export type CursorReaction = 'startle' | 'petted' | 'poked';
/** Reactions the throttle tracks (cursor); dev reactions keep their own memory (`DevState`), M3 adds system ones. */
export type ReactionKey = CursorReaction;

/** Anti-spam memory (SPEC §4.1): per-reaction last fire, the last unsolicited line, the dedup queue. */
export interface ThrottleState {
  readonly firedAt: Readonly<Partial<Record<ReactionKey, number>>>;
  readonly lastLineAt: number | null;
  /** Dedup queue: when each reaction kind was last queued; the newest replaces an older one. */
  readonly pending: Readonly<Partial<Record<ReactionKey, number>>>;
}

/**
 * A daily window in local minutes after midnight, `[fromMin, toMin)`; `fromMin > toMin` runs over midnight,
 * `fromMin === toMin` is empty (`core/clock.ts`).
 */
export interface DailyWindow {
  readonly fromMin: number;
  readonly toMin: number;
}

/**
 * The quiet-hours window. Bounds (0…1439) are validated by the zod settings contract where the setting enters (M5);
 * core does not re-check them.
 */
export type QuietHours = DailyWindow;

export type SurfaceKind = Surface['kind'];

/** Mood bands (SPEC §4.5, `core/mood.ts` `bandOf`): they gate and bias activity picks; never a penalty. */
export type MoodBand = 'low' | 'mid' | 'high';

/** Inclusive `[min, max]`; the picker draws uniformly inside it. */
export interface Range {
  readonly min: number;
  readonly max: number;
}

/**
 * What an activity does on stage (SPEC §4.3, M1 shared set from existing anims): hold the pack's base idle, play one
 * animation, sit on the edge (`sit_edge`), or stroll to a random reachable x on the current surface. Timed actions
 * carry their duration; a stroll lasts as long as its walk.
 */
export type ActivityAction =
  | { readonly kind: 'idle'; readonly durationMs: Range }
  | { readonly kind: 'play'; readonly anim: AnimName; readonly durationMs: Range }
  | { readonly kind: 'sit'; readonly durationMs: Range }
  /** Distance in art px (× DIP per art px at use, so it scales with the size preset). */
  | { readonly kind: 'stroll'; readonly distanceArt: Range };

/**
 * One entry of an activity catalogue (`content/activities.ts`; per-character weights in M1-15). `Id` is `string` only
 * where a catalogue is declared (the declaration is what `ActivityId` is derived from); everywhere else it is `ActivityId`.
 */
export interface ActivityDef<Id extends string = ActivityId> {
  readonly id: Id;
  readonly does: ActivityAction;
  /** Relative pick weight (> 0). */
  readonly weight: number;
  /** Surfaces it may start on. */
  readonly where: readonly SurfaceKind[];
  /** Mood bands it may start in; absent = any. */
  readonly moods?: readonly MoodBand[];
  /** Weight multiplier (> 0) per mood band (SPEC §4.5: bands bias, never forbid — use `moods` to gate); absent = 1. */
  readonly moodWeight?: Readonly<Partial<Record<MoodBand, number>>>;
  /** Local time of day it may start in; absent = any. */
  readonly hours?: DailyWindow;
  /** Ms after it last started before it may start again (0 = none; recency still lowers a repeat). */
  readonly cooldownMs: number;
}

/** When an activity last started. */
export interface RecentActivity {
  readonly id: ActivityId;
  readonly at: number;
}

/** A pointer sample, stamped with main's receipt time. */
export interface CursorSample {
  readonly x: number;
  readonly y: number;
  readonly at: number;
}

/**
 * Cursor memory for the gestures (`core/cursor.ts`): recent pointer samples for startle speed and petting circles
 * (bounded by `CURSOR_TRAIL.samples`) and recent pokes for the burst (bounded by `POKE.burst`).
 */
export interface CursorMemory {
  /** Oldest first; cleared when the pointer leaves and when a petting circle completes. */
  readonly trail: readonly CursorSample[];
  /** Click times, oldest first. */
  readonly pokes: readonly number[];
}

/**
 * Why the user is away besides input idleness: the session is locked, or the PC is suspended (`power` events). A lock
 * outranks a suspend: resuming a locked session leaves it locked (SPEC §4.1 sleep row, plan M1-11).
 */
export type Away = 'lock' | 'suspend';

/**
 * What main last reported about the user and the stage: the core re-derives `sleep` / `hidden` from it whenever a
 * timed state ends (`core/sleep.ts` `settle`), so a request that had to wait is never lost (plan M1-04 `defer`).
 */
export interface Presence {
  /** The last `user-idle` report (ms since the last user input); 0 once the user is known to be present. */
  readonly idleMs: number;
  readonly away: Away | null;
  /** The stage is shown (`visibility`); hidden → `hidden` (SPEC §4.1, 95). */
  readonly shown: boolean;
}

/** A state that ends on its own at `until`. */
interface Timed {
  readonly since: number;
  readonly until: number;
}

/** A state an event ends; `until` is an optional cap (an activity's max duration), null = open-ended. */
interface Open {
  readonly since: number;
  readonly until: number | null;
}

/** One Claude Code session as the core tracks it (plan M4 Design → Core): its helper count and per-slot cooldowns. */
export interface DevSlot {
  readonly id: SlotId;
  /** Last signal from it; unseen for `DEV_SLOT_TTL_MS` → pruned. */
  readonly seenAt: number;
  /** Subagents running (`helpers-start` − `helpers-stop`, never below 0). */
  readonly helpers: number;
  /** Last fire of each `scope: 'slot'` reaction for this session. */
  readonly firedAt: Readonly<Partial<Record<DevReactionKey, number>>>;
}

/**
 * The watched CI as the reactions know it (the backstop to `ciStep`'s own dedup): `red` = the last outcome was this
 * failed run; `quiet` = no red outstanding, `lastRedRun` = the last red already reacted to (it never reacts twice).
 */
export type CiMemory =
  { readonly kind: 'quiet'; readonly lastRedRun: RunId | null } | { readonly kind: 'red'; readonly runId: RunId };

/** A dev signal with a reaction row waiting in the dedup queue (one per `DEV_REACTIONS` row, the newest wins). */
export interface QueuedDev {
  readonly signal: DevSignal;
  readonly queuedAt: number;
}

/** Dev reaction memory (`core/dev/reactions.ts`): sessions, global cooldowns, CI dedup, the queue. */
export interface DevState {
  /** ≤ `DEV_SLOTS_MAX`, least recently seen first. */
  readonly slots: readonly DevSlot[];
  /** Last fire of each `scope: 'global'` reaction. */
  readonly firedAt: Readonly<Partial<Record<DevReactionKey, number>>>;
  readonly ci: CiMemory;
  /** Oldest first. */
  readonly pending: readonly QueuedDev[];
}

/** States a reaction returns to when it ends. */
export type RestingBehavior =
  | (Open & { readonly kind: 'idle'; readonly anim: AnimName })
  | (Open & { readonly kind: 'sit_edge' })
  | (Open & { readonly kind: 'activity'; readonly id: ActivityId; readonly anim: AnimName });

/** Omit over each member of a union (plain `Omit` would collapse it). */
type Untimed<T> = T extends unknown ? Omit<T, 'since' | 'until'> : never;

/**
 * What a reaction resumes: a resting state's kind and payload; its times are stamped when it resumes
 * (`resumeBehavior`). Walk and turn are not resumable: an interrupted walk is re-planned from where it stopped.
 */
export type Resume = Untimed<RestingBehavior>;

export type SwitchMode = 'walk' | 'poof';

/** A character ready to take over (SPEC §4.4): its checked pack and the mood stored for it (per character, §4.5). */
export interface Arrival {
  readonly character: CharacterRef;
  readonly mood: MoodState;
}

/**
 * A switch the user asked for that has not started on stage (`core/switch.ts`): its pack is loading since
 * `requestedAt` (refused once `SWITCH_LOAD_TIMEOUT_MS` has run out, or when the clock stepped back past it: the current
 * character stays, SPEC §4.4), or it is loaded and waits until a switch may preempt.
 */
export type SwitchRequest =
  | { readonly kind: 'loading'; readonly id: CharacterId; readonly mood: MoodState; readonly requestedAt: number }
  | ({ readonly kind: 'ready' } & Arrival);

/** Whole walk strides off (or back onto) the stage past its nearest side, as `core/travel.ts` plans them. */
export interface SwitchWalk {
  readonly dir: Direction;
  readonly steps: number;
  readonly stepDip: number;
}

/**
 * How the old character leaves (D-8): a poof (smoke) where it stands, or a turn then a walk past the nearest side of
 * the stage. `pos` keeps the spot it left from, where the new one arrives.
 */
type SwitchOut =
  /** `until` = the swap (`SWITCH_POOF.swapMs`, under the opaque cover frames); `coverUntil` = the cloud's end (D-33). */
  | { readonly mode: 'poof'; readonly coverUntil: number }
  | (SwitchWalk & { readonly mode: 'walk'; readonly leg: 'turn' | 'walk' });

/**
 * How the new one arrives at `pos`: a poof (`until` = the cover cloud's end, D-33), or a walk in from `x0` (off stage, the side the old one left by) to
 * `x1 = x0 + dirSign(dir) · steps · stepDip` — the shown walk's sampled end, which the arrival takes as `pos.x` (it may
 * differ from the spot by FP rounding, as `walk.x1` does).
 */
type SwitchIn =
  { readonly mode: 'poof' } | (SwitchWalk & { readonly mode: 'walk'; readonly x0: number; readonly x1: number });

/** Which side of the character the chat bubble sits on (main places it, ADR 017); the chat body faces it. */
export const CHAT_SIDES = ['left', 'right'] as const satisfies readonly Direction[];
export type ChatSide = (typeof CHAT_SIDES)[number];

/**
 * What the chat body shows (plan M2 Design → Core → Engine): attending, thinking (waiting, running tools), talking
 * (opens with the reply's emotion for `CHAT_EMOTION_HOLD_MS` when there is one, `until` = the beat's end, then the
 * talk body with `until` null), acting (the reply's action once, `until` = its `holdMs`, then attending).
 */
export type ChatPhase = 'listening' | 'thinking' | 'talking' | 'acting';

/**
 * The open chat (`core/chat.ts`): it outlives a drag, fall and landing (the body resumes the phase after them) and ends
 * on close, hidden or a switch. `phase` = where the turn is, which the body resumes (an action is never replayed).
 */
export interface ChatSession {
  readonly side: ChatSide;
  readonly phase: Exclude<ChatPhase, 'acting'>;
}

/**
 * SPEC §4.1 states as built in M1 (run/climb/hang/peek wait for the M1b art pass; talk/think/focus for M2/M3).
 * `turn` plays forward before a walk and reversed after it (`then: front`); a walk lasts `since` → `until` (arrival).
 */
export type Behavior =
  | RestingBehavior
  | (Timed & {
      readonly kind: 'turn';
      readonly dir: Direction;
      readonly then: { readonly kind: 'walk'; readonly x1: number } | { readonly kind: 'front' };
    })
  /** `x1 = x0 + dirSign(dir) · steps · stepDip`; the shown walk and `travelX` sample the stored strides. */
  | (Timed & {
      readonly kind: 'walk';
      readonly dir: Direction;
      readonly x0: number;
      readonly x1: number;
      readonly steps: number;
      readonly stepDip: number;
    })
  | (Timed & {
      readonly kind: 'react';
      /** A cursor gesture, or a dev signal's `DEV_REACTIONS` row (it runs at that row's priority). */
      readonly reaction: CursorReaction | DevReactionKey;
      readonly anim: AnimName;
      readonly resume: Resume;
      /**
       * Absolute deadline of the interrupted rest (the `wakeAt` a `sit_edge`/`activity` had, carried through chained
       * reactions); null = none, the engine re-picks when the reaction ends (M1-14).
       */
      readonly restUntil: number | null;
    })
  | (Open & { readonly kind: 'drag' })
  | (Timed & { readonly kind: 'fall'; readonly path: readonly PathSegment[] })
  | (Timed & { readonly kind: 'land' })
  | (Open & { readonly kind: 'sleep' })
  /** Radial menu open: attending, front-facing (SPEC §4.1, priority 60). */
  | (Open & { readonly kind: 'menu' })
  /**
   * Chat open (priority 62, M2-07): the shown `anim` and `facing` are kept so a re-show and the "same pose" action
   * fallback need nothing else; `until` per `ChatPhase`. Only entered with `CoreState.chat` set.
   */
  | (Open & { readonly kind: 'chat'; readonly phase: ChatPhase; readonly anim: AnimName; readonly facing: Facing })
  /** The old character leaving for `to` (already loaded); `until` = the poof's swap or the end of the current leg. */
  | (Timed & { readonly kind: 'switch_out'; readonly to: Arrival } & SwitchOut)
  /** The new character arriving (committed); `until` = the end of the cover cloud or the walk-in arrival. */
  | (Timed & { readonly kind: 'switch_in' } & SwitchIn)
  | (Open & { readonly kind: 'hidden' });

export type BehaviorKind = Behavior['kind'];

/**
 * Rows of the SPEC §4.1 priority table M1 uses (numbers in `content/behavior.ts` `PRIORITY`). `activity` is the
 * baseline row («нічого»): every resting or travelling state runs at it. M3/M4 add system and dev reaction rows.
 */
export type Interrupt = 'drag' | 'hidden' | 'switch' | 'chat' | 'menu' | 'cursor' | 'sleep' | 'activity' | 'dev';

/** Rows with one fixed priority (`PRIORITY`); a `dev` reaction runs at its own `DEV_REACTIONS` row's (M4-03). */
export type FixedRow = Exclude<Interrupt, 'dev'>;

/**
 * After a wake from `sleep` / `hidden` (desktop sensing was off, SPEC §4.2) the next activity pick waits for the first
 * `world` snapshot, so it sees the current surfaces, at most `WAKE_WORLD_WAIT_MS` from `since` (plan M1-14). `waiting`:
 * no pick has come due yet. `holding`: a resting state came due and is held — its `wakeAt` (or, while a reaction
 * interrupts it, the reaction's `restUntil` when it carries one) is the end of the wait, released to now by the
 * snapshot. The engine turns `holding` back into `waiting` whenever the behaviour is neither resting nor a reaction.
 */
export type WorldWait = { readonly kind: 'waiting' | 'holding'; readonly since: number };

/**
 * The first-run welcome (plan M-DIST First-run experience (a), `core/welcome.ts`): `none` = not asked for this run;
 * `waiting` = asked (`app{op: 'first-run'}`), the character not settled on stage yet; `settling` = on stage and settled
 * since `since`, due at `since + WELCOME.delayMs`; `done` = told or dropped (chat open), never again this run.
 */
export type WelcomeState =
  { readonly kind: 'none' | 'waiting' | 'done' } | { readonly kind: 'settling'; readonly since: number };

export interface CoreState {
  readonly rng: RngState;
  readonly character: CharacterRef;
  readonly world: World;
  readonly pos: Placement;
  /** Last travel direction; front-facing states ignore it. */
  readonly facing: Direction;
  readonly behavior: Behavior;
  readonly mood: MoodState;
  readonly throttle: ThrottleState;
  readonly cursor: CursorMemory;
  /** Dev reaction memory (M4-03). */
  readonly dev: DevState;
  readonly presence: Presence;
  /** A requested switch not yet on stage (`core/switch.ts`); null = none. */
  readonly switching: SwitchRequest | null;
  /** The open chat (`core/chat.ts`); null = closed. Set whenever `behavior` is `chat`. */
  readonly chat: ChatSession | null;
  /** Last start of each activity picked so far, newest first, one entry per id (recency penalty + cooldowns). */
  readonly recent: readonly RecentActivity[];
  /** Whether the stage window currently lets clicks through (main mirrors it with setIgnoreMouseEvents). */
  readonly hitThrough: boolean;
  /** The post-wake wait for the first `world` snapshot (`WorldWait`); null = no wait. */
  readonly worldWait: WorldWait | null;
  /** The first-run welcome (MD-06); main asks for it once per profile. */
  readonly welcome: WelcomeState;
  /**
   * The behaviour's own next deadline (D-27, F2), as the core modules write it; null = nothing due of its own. Main
   * schedules the engine's `EngineStep.wakeAt` instead, which also covers a loading switch's timeout (`core/switch.ts`).
   */
  readonly wakeAt: number | null;
}

/** Stage input. Pointer samples are stamped with main's receipt time (`now`). */
export type PointerInput =
  /** Alpha hit-test result (`stage:hit`): is the cursor over an opaque pixel of the character? */
  | { readonly kind: 'hover'; readonly overOpaque: boolean }
  | { readonly kind: 'pointer'; readonly x: number; readonly y: number }
  | { readonly kind: 'pointer-leave' }
  | { readonly kind: 'click' }
  | { readonly kind: 'drag-start' }
  /** Release point and fling velocity (DIP/s); physics clamps the speed (M1-08). */
  | {
      readonly kind: 'drag-end';
      readonly x: number;
      readonly y: number;
      readonly vx: number;
      readonly vy: number;
    }
  /** Right-click at the cursor point; the menu opens there (M1-25 `OpenMenu`). */
  | { readonly kind: 'context-menu'; readonly x: number; readonly y: number };

export type PowerState = 'lock' | 'unlock' | 'suspend' | 'resume';

export type CoreEvent =
  /** The `wakeAt` deadline came due. */
  | { readonly type: 'tick' }
  | { readonly type: 'world'; readonly world: World }
  | { readonly type: 'input'; readonly input: PointerInput }
  | { readonly type: 'user-idle'; readonly idleMs: number }
  | { readonly type: 'power'; readonly state: PowerState }
  | { readonly type: 'visibility'; readonly shown: boolean }
  /** Switch to `to`, which arrives with its stored mood. */
  | { readonly type: 'switch'; readonly to: CharacterId; readonly mood: MoodState }
  | {
      readonly type: 'character-loaded';
      readonly id: CharacterId;
      readonly ok: true;
      readonly anims: readonly AnimName[];
    }
  | { readonly type: 'character-loaded'; readonly id: CharacterId; readonly ok: false }
  | { readonly type: 'menu-closed' }
  /** The chat bubble opened beside the character on `side` (again: it moved), or closed (plan M2 Design → Core). */
  | { readonly type: 'chat'; readonly op: 'open'; readonly side: ChatSide }
  | { readonly type: 'chat'; readonly op: 'close' }
  /**
   * One per turn phase, never per chunk: the model is working (thinking, tools), `say` started streaming with the
   * reply's `emotion` (a pack anim or `neutral`; null = none yet), the reply ended with its optional `action`.
   */
  | { readonly type: 'turn'; readonly phase: 'thinking' }
  | { readonly type: 'turn'; readonly phase: 'talking'; readonly emotion: string | null }
  | { readonly type: 'turn'; readonly phase: 'done'; readonly action: AiActionId | null }
  /** A Claude Code / CI / handoff / MCP signal (plan M4 Design → Core, M4-03). */
  | { readonly type: 'dev'; readonly signal: DevSignal }
  /** App lifecycle facts from main: `first-run` = this profile was never welcomed (M-DIST MD-06, `core/welcome.ts`). */
  | { readonly type: 'app'; readonly op: 'first-run' };

export type CoreEventType = CoreEvent['type'];

/** Head marks M1 uses (plan check (h)); names match `assets-src/fx/marks.ts`, placed from the rig `fx` anchor. */
export type HeadMark = 'zzz' | 'heart' | 'sweat' | 'exclaim' | 'question' | 'smoke';
/** Covers (D-33, ART-BIBLE §11.6): body-sized FX placed from the foot pivot; names match `assets-src/fx/cover.ts`. */
export type CoverMark = 'poof';
/** Everything an `Fx` effect can show: a head mark or a cover. */
export type FxMark = HeadMark | CoverMark;

export type SensingRate = 'off' | 'slow' | 'fast';

/**
 * What the core asks main to tell besides dev notices: the first-run welcome (MD-06). Not gated by the dev `notices`
 * switch; main writes `welcomed` on the `PersistWelcomed` that comes with it.
 */
export interface WelcomeNotice {
  readonly kind: 'welcome';
}

/** Why the core refused an event or an init (rules/core.md: invalid input → unchanged state + this). */
export type RejectReason = 'non-finite' | 'out-of-range' | 'too-many' | 'duplicate' | 'no-idle';

export type Effect =
  | {
      readonly type: 'Show';
      readonly anim: AnimName;
      readonly facing: Facing;
      readonly playback: 'fwd' | 'rev';
      readonly motion: Motion;
    }
  /**
   * `untilMs` = absolute end; null = until the next `Show` or until hidden (sleep's Zzz). Every `Show` clears a
   * null-FX, so a still `Show` re-emitted while asleep (a re-home, M1-14/22) re-emits the Zzz with it.
   */
  | { readonly type: 'Fx'; readonly mark: FxMark; readonly untilMs: number | null }
  | { readonly type: 'SetHitThrough'; readonly ignore: boolean }
  | { readonly type: 'OpenMenu'; readonly x: number; readonly y: number }
  | { readonly type: 'LoadCharacter'; readonly id: CharacterId }
  | { readonly type: 'CommitSwitch'; readonly id: CharacterId }
  /**
   * A requested switch to `id` will not happen (its load timed out, a newer request replaced it, or the core refused
   * the loaded pack): main logs it and drops that pack's loading or loaded atlas. A load that failed needs none: main
   * reported it. It may name the character on stage (a request back to the one leaving, `core/switch.ts`): main then
   * only cancels that load and keeps the atlas the stage shows (M1-30).
   */
  | { readonly type: 'AbortSwitch'; readonly id: CharacterId; readonly reason: 'timeout' | 'superseded' | 'refused' }
  | { readonly type: 'PersistMood'; readonly id: CharacterId; readonly mood: MoodState }
  | { readonly type: 'PersistActive'; readonly id: CharacterId }
  | { readonly type: 'SetSensing'; readonly desktop: SensingRate; readonly idle: Exclude<SensingRate, 'off'> }
  /**
   * The core ended the open chat (M2-07): the stage was hidden, a switch started (also: a chat opened while either is
   * on), or the user went away (lock / suspend). Main aborts the turn in flight and closes the bubble (M2-18);
   * idempotent there (a refused open while hidden re-emits it). A user close needs none.
   */
  | { readonly type: 'EndChat'; readonly reason: 'hidden' | 'switch' | 'away' }
  /**
   * A dev signal asks main to tell something (M4-04, `core/dev/notices.ts`): the core already decided it may (not
   * hidden or away, quiet hours, the line gap for character lines); main fills the text and shows it in the bubble, or
   * as a line in an open chat (M4-17). Or the first-run welcome (`core/welcome.ts`, MD-06).
   */
  | { readonly type: 'Notice'; readonly notice: Notice | WelcomeNotice }
  /**
   * The core is done with the first-run welcome (`core/welcome.ts`): told (with its `Notice`) or dropped because a chat
   * opened first. Main writes settings `welcomed: true` on it, and only on it. Once per armed welcome.
   */
  | { readonly type: 'PersistWelcomed' }
  | { readonly type: 'Rejected'; readonly event: CoreEventType; readonly reason: RejectReason };

export interface StepResult {
  readonly state: CoreState;
  readonly effects: readonly Effect[];
}

/**
 * What the engine's `step` returns (`core/behavior/engine.ts`): the next state, its effects, and when main must wake the
 * core next with a `tick` (min of the behaviour's `wakeAt` and a loading switch's timeout; null = nothing due).
 */
export interface EngineStep extends StepResult {
  readonly wakeAt: number | null;
}
