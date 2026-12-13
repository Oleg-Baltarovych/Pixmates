// Stage controller (plan M0-06, M1-22): feeds input and sensor reports into the core, wakes it on its `wakeAt` with one
// timer, and interprets every effect it returns: `stage:frame-state` snapshots, click-through, the switch's pack
// loading, persistence and sensor cadence. Owns the overlay geometry, the integer sprite scale (D-10) and the layer
// mode (D-9). It decides no behaviour: the core does.
import type { BrowserWindow, BrowserWindowConstructorOptions, Display } from 'electron';
import { POINTER_SAMPLES, STAGE_ACTIONS, STAGE_HIT } from '../../content/cursor.ts';
import { NEW_CHARACTER_MOOD } from '../../content/mood.ts';
import {
  DEFAULT_LAYER,
  DEFAULT_SIZE_PRESET,
  MAX_HEIGHT_FRACTION,
  MIN_SCALE,
  SIZE_PRESETS_DIP,
  type SizePreset,
} from '../../content/stage.ts';
import { maxScale, presetScales, stepScale, type ScaleInput } from '../../core/scale.ts';
import { sensingOf, type Sensing } from '../../core/sensing.ts';
import { initialState } from '../../core/state.ts';
import { switchTarget } from '../../core/switch.ts';
import { shownAt, step, wakeAtOf } from '../../core/behavior/engine.ts';
import type { DevSignal } from '../../core/dev/signals.ts';
import type {
  CharacterId,
  CoreEvent,
  CoreState,
  DesktopWindow,
  Effect,
  EngineStep,
  FxMark,
  Layer,
  MoodState,
  PowerState,
  StepResult,
  World,
} from '../../core/types.ts';
import { CHANNEL, type PayloadOf, type StageAnimation, type StageInput } from '../../shared/ipc.ts';
import { resolveAnim, type Manifest } from '../../shared/pack.ts';
import type { WindowRole } from '../../shared/windows.ts';
import { sendEvent, type EventTargets, type IpcRouter } from '../ipc/handle.ts';
import type { StageFxAtlas } from '../characters/fx-atlas.ts';
import type { CharacterPack } from '../characters/registry.ts';
import type { StageCharacter } from '../characters/selection.ts';
import type { MenuSwitching } from '../menu/state.ts';
import { WakeScheduler } from '../scheduler/scheduler.ts';
import { RateGate } from '../../shared/rate-gate.ts';
import { LatestGate } from './rate-gate.ts';

/** One `stage:characters` animation entry from a validated manifest animation (pivot and facing pass through). */
export function stageAnimation(a: Manifest['animations'][string]): StageAnimation {
  return {
    frames: a.frames,
    fps: a.fps,
    loop: a.loop,
    origin: a.origin ?? { x: 0, y: 0 },
    // Per-animation pivot (sit_edge seat) and authored facing (ADR 010); the renderer mirrors facing in the dev cycle
    // (MA-33) and applies the pivot from M1.
    ...(a.anchor ? { anchor: a.anchor } : {}),
    ...(a.facing ? { facing: a.facing } : {}),
    // FX anchors (M1-16), checked against the frame again by the stage:characters contract (M1-17).
    ...(a.fx ? { fx: a.fx } : {}),
  };
}

export type LayerMode = Layer;

interface Sizing {
  readonly frameH: number;
  readonly refH: number | undefined;
}

/** Overlay window on the display's work area (SPEC §3.1 variant A). */
export function stageWindowOptions(
  display: Pick<Display, 'workArea'>,
): Omit<BrowserWindowConstructorOptions, 'webPreferences' | 'show'> {
  return {
    ...display.workArea,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    title: 'Pixmates',
  };
}

/** Per-character mood storage as the controller uses it (`storage/moods.ts` `MoodBuffer` over the DB). */
export interface MoodPort {
  /** The stored (or still buffered) mood; undefined = a character never seen before. */
  load(id: CharacterId): MoodState | undefined;
  /** `PersistMood`: buffered; one write `MOOD_FLUSH_MS` after the first change (a throttle, not a debounce). */
  persist(id: CharacterId, mood: MoodState): void;
  /** Writes what is buffered now (a switch commits, the app quits). */
  flush(): void;
}

export interface StageControllerDeps {
  readonly stage: () => BrowserWindow | undefined;
  readonly display: () => Pick<Display, 'workArea' | 'scaleFactor'>;
  /** The cursor in screen DIP (`screen.getCursorScreenPoint`): where a right-click opens the menu. */
  readonly cursor: () => { readonly x: number; readonly y: number };
  /** Main's clock (`Date.now()`): the core's `now`, its deadlines and the frame-state `sinceMs`. */
  readonly now: () => number;
  readonly seed: number;
  /** Packs on stage (1 in product; ≤ 4 in the dev lineup). Empty = no valid pack: nothing to draw or size. */
  readonly characters?: () => readonly StageCharacter[];
  /** Dev: cycle idle → walk → happy. */
  readonly animCycle?: boolean;
  /** Local time = UTC + this many minutes (activity time-of-day windows); default 0. */
  readonly tzOffsetMin?: () => number;
  /** Size preset and layer to start with (settings). */
  readonly initial?: { readonly preset?: SizePreset; readonly layer?: LayerMode };
  /** A registered pack by id (the switch target); absent = no switch can load. */
  readonly pack?: (id: CharacterId) => CharacterPack | undefined;
  readonly moods?: MoodPort;
  /** `PersistActive`: the character on stage after a switch (settings). */
  readonly persistActive?: (id: CharacterId) => void;
  /**
   * `OpenMenu` at (x, y) overlay DIP: true when the radial menu window opened (`main/menu/service.ts`). False / absent
   * → the core is told the menu closed, so it never waits in `menu` for a window that does not exist.
   */
  readonly openMenu?: (x: number, y: number) => boolean;
  /**
   * After every dispatch: the menu side compares the window with the core (closes it once the behaviour left `menu`,
   * e.g. hidden or a fall; pushes a changed `menu:state`).
   */
  readonly syncMenu?: () => void;
  /** After a `CommitSwitch`: the pack now on stage (tray icon and list follow it). */
  readonly onCommit?: (pack: CharacterPack) => void;
  /** The validated FX marks atlas (`characters/fx-atlas.ts`, M1-29); absent = none (the stage draws no marks). */
  readonly fx?: StageFxAtlas;
  /**
   * `EndChat` (M2-18): the core ended the chat (hidden / a switch on stage / away); the chat controller aborts the turn
   * and hides the bubble. Idempotent on its side (a refused open re-emits it).
   */
  readonly endChat?: (reason: EndChatReason) => void;
  /** After every dispatch, like `syncMenu`: the chat side moves the bubble once the character rests somewhere new. */
  readonly syncChat?: () => void;
  /** After every dispatch, like `syncMenu`: the git/CI watcher reads the user's presence (M4-14, D-59, `ciPresenceOf`). */
  readonly syncDev?: () => void;
  /** `Notice` (M4-17): the core lets a dev notice be told now; `companion/notices.ts` fills the text and shows it. */
  readonly notice?: (notice: NoticeEffect['notice']) => void;
  /** `PersistWelcomed` (MD-07): the core is done with the first-run welcome (told or dropped); main writes `welcomed`. */
  readonly persistWelcomed?: () => void;
}

type NoticeEffect = Extract<Effect, { type: 'Notice' }>;

/** Why the core ended the chat (`EndChat`). */
export type EndChatReason = Extract<Effect, { type: 'EndChat' }>['reason'];
/** The chat's core events: the bubble opened / closed, one per turn phase (M2-07). */
export type ChatCoreEvent = Extract<CoreEvent, { type: 'chat' | 'turn' }>;

/** A box in DIP (screen or overlay, as stated where used). */
export interface DipBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type FrameState = PayloadOf<'stage:frame-state'>;
/** One step of the core: an event through the engine, or a dev scenario's transition (`runCore`). */
type CoreStep = (core: CoreState, now: number) => EngineStep;
/** A pure core transition (core functions on the state), as a dev scenario runs it (`runCore`). */
export type CoreTransition = (state: CoreState, now: number) => StepResult;
type ShowEffect = Extract<Effect, { type: 'Show' }>;
/** The last `Show` as the stage draws it: the anim resolved through the manifest fallbacks, stamped at its `now`. */
type Shown = Omit<ShowEffect, 'type'> & { readonly sinceMs: number; readonly rest: FrameState['rest'] };

/**
 * What stands on the surface for a pose (D-32): an anim with its own pivot (the seated `sleep` / `sit_edge`, placed by
 * the seat) keeps it on an edge, where the legs hang over; on the floor nothing hangs past the work-area bottom, so it
 * stands on its lowest opaque row. Main states it from the core's surface and the manifest pivot; the stage finds
 * that row in the frames it drew (the core has no pack geometry, main no pixels).
 */
export function restOf(
  surface: CoreState['pos']['surface']['kind'],
  anim: { readonly anchor?: unknown } | undefined,
): FrameState['rest'] {
  return surface === 'floor' && anim?.anchor !== undefined ? 'lowest-row' : 'anchor';
}

export class StageController {
  readonly #deps: StageControllerDeps;
  /** Undefined until attach (display metrics exist only after app ready) and while no valid pack is on stage. */
  #core: CoreState | undefined;
  #attached = false;
  /** The pack the core last refused; not retried (or re-logged) until the primary pack changes. */
  #refused: string | undefined;
  /** Rejections seen per `event:reason`, so a broken sensor logs once (then at powers of ten), not per event. */
  readonly #rejected = new Map<string, number>();
  #preset: SizePreset;
  #scale = MIN_SCALE;
  #layer: LayerMode;
  /** The controller pushes to the stage window only; `sendEvent` refuses a channel that does not list it. */
  readonly #targets: EventTargets = (role) => (role === 'stage' ? this.#deps.stage()?.webContents : undefined);
  /** The one wake timer: a `tick` at the engine's `wakeAt`. */
  readonly #scheduler: WakeScheduler;
  /** `stage:input` pointer samples per sender role, ≤ `POINTER_SAMPLES.hz`. */
  readonly #pointerGates = new Map<WindowRole, RateGate>();
  /** `click` / `context-menu` / `drag-start` per sender role, ≤ `STAGE_ACTIONS.hz`. */
  readonly #actionGates = new Map<WindowRole, RateGate>();
  /** The last `stage:input` delivered per sender: an exact repeat of `drag-end` / `pointer-leave` is dropped. */
  readonly #lastInput = new Map<WindowRole, StageInput>();
  /** `stage:hit` per sender role, ≤ `STAGE_HIT.hz`, the latest always delivered. */
  readonly #hitGates = new Map<WindowRole, LatestGate<boolean>>();
  /** Events raised while effects are interpreted (a refused load, a menu that cannot open) run after them, in order. */
  readonly #queue: CoreStep[] = [];
  #draining = false;
  /** Sensed desktop windows (overlay DIP, front to back); empty until the desktop sensor reports. */
  #windows: readonly DesktopWindow[] = [];
  /** Whether the stage window is shown (tray toggle): while hidden it never captures the mouse. */
  #shown = true;
  #sensing: ((sensing: Sensing) => void) | undefined;
  /** The character a committed switch put on stage (replaces `characters()` from then on). */
  #committed: StageCharacter | undefined;
  /** The switch target whose atlas the stage is building (`stage:characters` slot `incoming`). */
  #incoming: StageCharacter | undefined;
  /**
   * The character main told the core is loaded (`character-loaded{ok: true}`): the only one a `CommitSwitch` may name.
   * Main never reports a load without the pack in hand, so a commit of anything else is a core bug (→ reset).
   */
  #ready: StageCharacter | undefined;
  #shownPose: Shown | undefined;
  /** Live marks: absolute end (main's clock) or null = until the next `Show` or hide (core `Fx` contract). */
  readonly #fx = new Map<FxMark, number | null>();
  #frameDirty = false;
  #seq = 0;
  /** The last snapshot pushed; re-pushed as is on `did-finish-load` (a reloaded stage resumes where it was). */
  #frame: FrameState | undefined;
  /** Step failures per error name, logged like rejections (once, then at powers of ten). */
  readonly #failures = new Map<string, number>();
  /** After quit: every call is a no-op (late tray / menu / sensor calls must not step or throw). */
  #disposed = false;
  /** The last switch target that timed out or was refused, until the next request (menu gallery ✗). */
  #switchFailed: CharacterId | undefined;

  constructor(deps: StageControllerDeps) {
    this.#deps = deps;
    this.#preset = deps.initial?.preset ?? DEFAULT_SIZE_PRESET;
    this.#layer = deps.initial?.layer ?? DEFAULT_LAYER;
    this.#scheduler = new WakeScheduler({
      now: deps.now,
      onDue: () => {
        this.#dispatch({ type: 'tick' });
      },
    });
  }

  /** The pack id on stage: the committed one after a switch, else the first of `characters()`. */
  get active(): CharacterId | undefined {
    return this.#characters()[0]?.pack.id;
  }

  /** Where a switch is heading (`switchTarget`): the pending target while one loads or waits, else `active`. */
  get heading(): CharacterId | undefined {
    return this.#core ? switchTarget(this.#core) : this.active;
  }

  get preset(): SizePreset {
    return this.#preset;
  }
  get scale(): number {
    return this.#scale;
  }
  get layer(): LayerMode {
    return this.#layer;
  }
  /** The switch phase as the menu shows it: the core's pending request, else the last failed target. */
  get menuSwitch(): MenuSwitching {
    const pending = this.#core?.switching;
    if (pending) return { kind: 'loading', key: pending.kind === 'loading' ? pending.id : pending.character.id };
    return this.#switchFailed === undefined ? { kind: 'none' } : { kind: 'failed', key: this.#switchFailed };
  }

  /** Read-only view of the core state (diagnostics, tests); main never edits it. */
  get core(): CoreState | undefined {
    return this.#core;
  }

  register(ipc: IpcRouter): void {
    ipc.on(CHANNEL.stageHit, ({ overOpaque }, role) => {
      this.#hitGateOf(role).offer(overOpaque);
    });
    ipc.on(CHANNEL.stageInput, (input, role) => {
      if (input.kind === 'context-menu') {
        // A menu opens only over the character: the core's hover state (last `stage:hit` opaque = click-through off,
        // plan M1-25) and, since the stage reports that hit itself, main's own cursor inside the character's frame
        // as the stage shows it now (M1-25 security review). A forged right-click elsewhere opens nothing. The stage
        // re-checks its hit right before the right-click, so a `stage:hit` the gate still holds from this sender is
        // applied first (M1-28 review); only for a right-click within `STAGE_ACTIONS`, so it never bypasses the gate.
        if (!this.#passes(input, role)) return;
        this.#hitGates.get(role)?.flush();
        const core = this.#core;
        if (!core || core.hitThrough) return;
        const cursor = this.#overlayCursor();
        if (!this.#onCharacter(core, cursor)) return;
        this.#lastInput.set(role, input);
        this.#dispatch({ type: 'input', input: { kind: 'context-menu', ...cursor } });
        return;
      }
      if (!this.#passes(input, role)) return;
      this.#lastInput.set(role, input);
      this.#dispatch({ type: 'input', input });
    });
    ipc.on(CHANNEL.stageLoaded, ({ key, ok }) => {
      this.#onLoaded(key, ok);
    });
  }

  /**
   * The `stage:input` rate limits (plan M1-22 + security review): pointer samples ≤ 30 Hz; the discrete kinds a hand
   * makes on purpose a few per second; `drag-end` / `pointer-leave` never rate-limited — they end a drag or a hover,
   * and dropping one could leave either stuck — only an exact repeat of the last delivered input is dropped (with
   * nothing delivered in between it finds the core where the first one left it, so it changes nothing).
   */
  #passes(input: StageInput, role: WindowRole): boolean {
    switch (input.kind) {
      case 'pointer':
        return gateOf(this.#pointerGates, role, POINTER_SAMPLES).pass(this.#deps.now());
      case 'click':
      case 'context-menu':
      case 'drag-start':
        return gateOf(this.#actionGates, role, STAGE_ACTIONS).pass(this.#deps.now());
      case 'drag-end':
      case 'pointer-leave':
        return !sameInput(input, this.#lastInput.get(role));
    }
  }

  #hitGateOf(role: WindowRole): LatestGate<boolean> {
    let gate = this.#hitGates.get(role);
    if (!gate) {
      gate = new LatestGate({
        ...STAGE_HIT,
        now: this.#deps.now,
        deliver: (overOpaque) => {
          // A hidden stage draws nothing, so nothing on it is opaque (a late or forged hit must not capture the mouse).
          this.#dispatch({ type: 'input', input: { kind: 'hover', overOpaque: overOpaque && this.#shown } });
        },
      });
      this.#hitGates.set(role, gate);
    }
    return gate;
  }

  /** Main's cursor in overlay DIP: where a right-click opens the menu. */
  #overlayCursor(): { readonly x: number; readonly y: number } {
    // The stage covers one display's work area (`display()`); if multi-monitor arrives, `display()` must return the
    // display the stage is on, or this point lands on the wrong screen.
    const cursor = this.#deps.cursor();
    const { workArea } = this.#deps.display();
    return { x: cursor.x - workArea.x, y: cursor.y - workArea.y };
  }

  /**
   * Whether `p` (overlay DIP) is inside the character's frame where the stage shows it now: the core's shown foot
   * pivot (`shownAt`), the pack's frame at the stage scale, placed by the shown anim's pivot (else the pack's).
   */
  #onCharacter(core: CoreState, p: { readonly x: number; readonly y: number }): boolean {
    const box = this.#frameBox(core);
    if (!box) return false;
    return p.x >= box.x && p.x < box.x + box.width && p.y >= box.y && p.y < box.y + box.height;
  }

  /**
   * The character's frame where the stage shows it now, overlay DIP: the core's shown foot pivot (`shownAt`), the
   * pack's frame at the stage scale, placed by the shown anim's pivot (else the pack's).
   */
  #frameBox(core: CoreState): DipBox | undefined {
    const manifest = this.#characters()[0]?.pack.manifest;
    if (!manifest) return undefined;
    const pivot = shownAt(core, this.#deps.now());
    const dipPerPx = this.#scale / this.#deps.display().scaleFactor;
    const width = manifest.frameSize.w * dipPerPx;
    const height = manifest.frameSize.h * dipPerPx;
    const shown = this.#shownPose ? manifest.animations[this.#shownPose.anim] : undefined;
    // Standing on its lowest row (D-32): the pack's feet anchor; the stage puts that row, not the frame bottom, on the
    // surface, so this box sits the frame's empty bottom rows (1 art px on the built-ins) higher than drawn.
    const anchor = this.#shownPose?.rest === 'anchor' ? (shown?.anchor ?? manifest.anchor) : manifest.anchor;
    return { x: pivot.x - anchor.x * width, y: pivot.y - anchor.y * height, width, height };
  }

  /** The character's shown frame in screen DIP (the chat bubble goes beside it); undefined without a core or pack. */
  chatFrame(): DipBox | undefined {
    const core = this.#core;
    const box = core ? this.#frameBox(core) : undefined;
    if (!box) return undefined;
    const { workArea } = this.#deps.display();
    return { ...box, x: box.x + workArea.x, y: box.y + workArea.y };
  }

  /** The body is in the chat pose (not dragged, falling or landing): the bubble may move to it. */
  get chatting(): boolean {
    return this.#core?.behavior.kind === 'chat';
  }

  /** The character is hidden (the notice bubble goes with it, M4-18). */
  get hidden(): boolean {
    return this.#core?.behavior.kind === 'hidden';
  }

  /** A chat event from the chat controller (open / close, a turn phase): the core runs the body (M2-07). */
  chatEvent(event: ChatCoreEvent): void {
    this.#dispatch(event);
  }

  /**
   * A dev signal (M4-10: a Claude Code hook mapped to its session slot; later CI, handoff, MCP): the core decides
   * whether and how the character reacts (drops it while hidden). Same path as every event, so `syncMenu` / `syncChat`
   * and every effect interpreter run.
   */
  devEvent(signal: DevSignal): void {
    this.#dispatch({ type: 'dev', signal });
  }

  /** This profile was never welcomed (M-DIST MD-07): the core holds the welcome until the character settles. */
  firstRun(): void {
    this.#dispatch({ type: 'app', op: 'first-run' });
  }

  /** Called once the stage window exists: click-through on, layer, scale. */
  attach(win: BrowserWindow): void {
    // Display metrics exist only after app ready, so the first scale is computed here, not in the constructor.
    this.#scale = this.#presetScale(this.#preset);
    this.#attached = true;
    this.#ensureCore();
    this.#applyHitThrough(win);
    this.#applyLayer(win);
    // Windows ends the session (shutdown, restart, log-off): no `before-quit` is guaranteed after it, so the buffered
    // moods are written now. Electron 45 delivers this on a window (`BaseWindow` `session-end`, win32 only);
    // `powerMonitor` `shutdown` is Linux / macOS only.
    win.on('session-end', () => {
      this.#deps.moods?.flush();
    });
    win.webContents.on('did-finish-load', () => {
      // A (re)loaded page knows nothing: what to draw, then where it is now (same snapshot, same `sinceMs`).
      this.#pushCharacters();
      if (this.#frame) sendEvent(this.#targets, 'stage', CHANNEL.stageFrameState, this.#frame);
    });
  }

  /**
   * The sensors' cadence sink (`SetSensing`). Called at once with the current cadence (`sensingOf`) when the core
   * exists, else when it is built; then on every `SetSensing`.
   */
  onSensing(sink: (sensing: Sensing) => void): void {
    this.#sensing = sink;
    if (this.#core) sink(sensingOf(this.#core));
  }

  /** A desktop sensor snapshot (overlay DIP, front to back). */
  onWindows(windows: readonly DesktopWindow[]): void {
    this.#windows = windows;
    this.#pushWorld();
  }

  onUserIdle(idleMs: number): void {
    this.#dispatch({ type: 'user-idle', idleMs });
  }

  onPower(state: PowerState): void {
    this.#dispatch({ type: 'power', state });
  }

  /**
   * The tray toggle showed or hid the stage window. Hidden: the core goes `hidden` (when it preempts), the cursor is
   * no longer over the character, and the window lets every click through until it is shown again.
   */
  setShown(shown: boolean): void {
    if (shown === this.#shown) return;
    this.#shown = shown;
    this.#dispatch({ type: 'visibility', shown });
    if (!shown)
      this.#dispatch({
        type: 'input',
        input: { kind: 'hover', overOpaque: false },
      });
    const win = this.#deps.stage();
    if (win) this.#applyHitThrough(win);
  }

  /** The menu window closed (Esc, blur, a choice, quit): the core leaves `menu`; outside it a no-op (plan M1-25). */
  menuClosed(): void {
    this.#dispatch({ type: 'menu-closed' });
  }

  /**
   * Dev capture scenarios only (plan M1-33, the scenario runner under `main/dev`; nothing in the product calls it, no
   * IPC reaches it): runs `transition` — core functions such as a fixed start state from `initialState`, then `startTravel` — on
   * the core as one step, its effects interpreted like an event's, then the core's own deadline is armed. Main still
   * decides nothing: the transition is the core's. Deliberately kept in the production bundle (a class method is not
   * tree-shaken): unreachable from IPC or any product path, so it is not a dev leak — don't add it to `DEV_MARKERS`.
   */
  runCore(transition: CoreTransition): void {
    this.#run((core, now) => {
      const result = transition(core, now);
      // A deadline already due runs at the scheduler's next timer turn.
      return { ...result, wakeAt: wakeAtOf(result.state, now) };
    });
  }

  /** Switch to `id` (tray, menu, hotkey): it arrives with its stored mood; the core runs the transition. */
  requestSwitch(id: CharacterId): void {
    if (this.#disposed) return;
    const mood = this.#deps.moods?.load(id) ?? {
      ...NEW_CHARACTER_MOOD,
      updatedAt: this.#deps.now(),
    };
    this.#dispatch({ type: 'switch', to: id, mood });
  }

  setPreset(preset: SizePreset): void {
    this.#preset = preset;
    this.#scale = this.#presetScale(preset);
    this.#pushCharacters();
    this.#pushWorld();
  }

  /** «Більше» / «Менше»: one integer step within [MIN_SCALE, clamp]. */
  nudge(delta: 1 | -1): void {
    const sizing = this.#sizing();
    if (!sizing) return;
    this.#scale = stepScale(this.#scale, delta, MIN_SCALE, maxScale(this.#scaleInput(0, sizing)));
    this.#pushCharacters();
    this.#pushWorld();
  }

  setLayer(layer: LayerMode): void {
    this.#layer = layer;
    const win = this.#deps.stage();
    if (win) this.#applyLayer(win);
    this.#pushWorld();
  }

  /** `display-metrics-changed` / `display-added` / `display-removed`: refit the overlay and the scale. */
  onDisplayChanged(): void {
    const win = this.#deps.stage();
    if (win) win.setBounds(this.#deps.display().workArea);
    this.#scale = this.#presetScale(this.#preset);
    this.#pushCharacters();
    this.#pushWorld();
  }

  /** Quit: no timer left, no sensor sink, no held hit. The core is not stepped again; later calls are no-ops. */
  dispose(): void {
    this.#disposed = true;
    this.#scheduler.dispose();
    for (const gate of this.#hitGates.values()) gate.dispose();
    this.#sensing = undefined;
  }

  #characters(): readonly StageCharacter[] {
    return this.#committed ? [this.#committed] : (this.#deps.characters?.() ?? []);
  }

  /** Sizing of the primary character (frame height + manifest `scaleRef`, ADR 009); undefined = nothing on stage. */
  #sizing(manifest = this.#characters()[0]?.pack.manifest): Sizing | undefined {
    if (!manifest) return undefined;
    return { frameH: manifest.frameSize.h, refH: manifest.scaleRef };
  }

  #scaleInput(targetDip: number, { frameH, refH }: Sizing): ScaleInput {
    const display = this.#deps.display();
    return {
      targetDip,
      scaleFactor: display.scaleFactor,
      frameH,
      refH,
      workAreaHeightDip: display.workArea.height,
      maxFraction: MAX_HEIGHT_FRACTION,
      minScale: MIN_SCALE,
    };
  }

  /** Preset scale for `sizing` (default: the primary character); MIN_SCALE when no pack is on stage. */
  #presetScale(preset: SizePreset, sizing = this.#sizing()): number {
    return sizing ? presetScales(SIZE_PRESETS_DIP, this.#scaleInput(0, sizing))[preset] : MIN_SCALE;
  }

  #pushCharacters(): void {
    const onStage = this.#characters().map((character) => ({
      character,
      slot: 'active' as const,
    }));
    const incoming = this.#incoming ? [{ character: this.#incoming, slot: 'incoming' as const }] : [];
    const entries = [...onStage, ...incoming].map(({ character: { key, label, pack }, slot }, index) => {
      const { manifest } = pack;
      const animations = Object.fromEntries(
        Object.entries(manifest.animations).map(([name, a]) => [name, stageAnimation(a)]),
      );
      return {
        key,
        slot,
        ...(label === undefined ? {} : { label }),
        frameSize: manifest.frameSize,
        anchor: manifest.anchor,
        animations,
        fallbacks: manifest.fallbacks,
        atlasUrl: `app://characters/${pack.id}/${pack.atlas}`,
        // The primary character follows the fine steps; lineup entries use the preset for their own frame size.
        scale:
          index === 0 || slot === 'incoming' ? this.#scale : this.#presetScale(this.#preset, this.#sizing(manifest)),
      };
    });
    const payload = {
      entries,
      fx: this.#deps.fx ?? null,
      animCycle: this.#deps.animCycle ?? false,
    };
    // No stage window yet: nothing to draw on; did-finish-load pushes again. Contract failures are logged by sendEvent.
    sendEvent(this.#targets, 'stage', CHANNEL.stageCharacters, payload);
  }

  #applyLayer(win: BrowserWindow): void {
    // D-9: «поверх усіх вікон» (screen-saver level, above the taskbar) or «лише на робочому столі».
    if (this.#layer === 'on-top') win.setAlwaysOnTop(true, 'screen-saver');
    else win.setAlwaysOnTop(false);
  }

  /** The core's click-through, except that a hidden stage never captures the mouse (plan M1-11/22). */
  #applyHitThrough(win: BrowserWindow): void {
    win.setIgnoreMouseEvents(!this.#shown || (this.#core?.hitThrough ?? true), {
      forward: true,
    });
  }

  /** What main knows about the desktop now: display, scale, layer, sensed windows, local time offset. */
  #world(): World {
    const display = this.#deps.display();
    return {
      workArea: {
        width: display.workArea.width,
        height: display.workArea.height,
      },
      windows: this.#windows,
      scale: this.#scale,
      scaleFactor: display.scaleFactor,
      layer: this.#layer,
      tzOffsetMin: this.#deps.tzOffsetMin?.() ?? 0,
    };
  }

  /** The core, built on first need after attach once a primary pack exists; undefined while there is none. */
  #ensureCore(): CoreState | undefined {
    if (this.#core || !this.#attached) return this.#core;
    const pack = this.#characters()[0]?.pack;
    if (!pack || pack.id === this.#refused) return undefined;
    const now = this.#deps.now();
    const result = initialState({
      seed: this.#deps.seed,
      character: { id: pack.id, anims: Object.keys(pack.manifest.animations) },
      world: this.#world(),
      mood: this.#deps.moods?.load(pack.id),
      now,
    });
    if (!result.ok) {
      this.#refused = pack.id;
      console.error(`[core] initial state rejected: ${result.reason}`);
      return undefined;
    }
    this.#core = result.state;
    // The core's first cadence (the engine emits `SetSensing` only on a change) and its first deadline.
    this.#sensing?.(sensingOf(result.state));
    this.#scheduler.schedule(wakeAtOf(result.state, now));
    return this.#core;
  }

  /** Scale, layer, display or windows changed: tell the core (a freshly built core already has this world). */
  #pushWorld(): void {
    if (this.#core) this.#dispatch({ type: 'world', world: this.#world() });
    else this.#ensureCore();
  }

  /** Steps the core with `event` and every event its effects raise, then pushes the stage snapshot once. */
  #dispatch(event: CoreEvent): void {
    this.#run(stepWith(event));
  }

  /** Runs `next` and every event its effects raise, then pushes the stage snapshot once. */
  #run(next: CoreStep): void {
    if (this.#disposed) return;
    this.#queue.push(next);
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (let next = this.#queue.shift(); next; next = this.#queue.shift()) this.#step(next);
    } catch (error: unknown) {
      // A core or effect-sink bug must not take the IPC handler or the wake timer down with it; the events still
      // queued in this dispatch are dropped. The name only: a message can carry paths or user data.
      this.#logCounted(
        this.#failures,
        '[core] step failed',
        error instanceof Error ? error.name : 'unknown',
        console.error,
      );
    } finally {
      this.#draining = false;
      this.#queue.length = 0;
    }
    this.#pushFrame();
    this.#deps.syncMenu?.();
    this.#deps.syncChat?.();
    this.#deps.syncDev?.();
  }

  #step(next: CoreStep): void {
    const core = this.#ensureCore();
    if (!core) return;
    const now = this.#deps.now();
    let wakeAt: number | null | undefined;
    try {
      const result = next(core, now);
      this.#core = result.state;
      for (const effect of result.effects) {
        // An effect reset the core (`#commit`): the rest of this step belongs to the core that was dropped.
        if (this.#core !== result.state) break;
        this.#interpret(effect, now);
      }
      if (this.#core === result.state) {
        // A hidden character shows nothing: its marks end with it (`Fx{untilMs: null}` lasts until hidden).
        if (result.state.behavior.kind === 'hidden' && this.#fx.size > 0) {
          this.#fx.clear();
          this.#frameDirty = true;
        }
        wakeAt = result.wakeAt;
      }
    } finally {
      // Whatever threw, the next wake is armed from the core main holds now (the timer that ran this step is spent).
      const current = this.#core;
      this.#scheduler.schedule(wakeAt !== undefined ? wakeAt : current ? wakeAtOf(current, now) : null);
    }
  }

  /** Logs `prefix: key` once, then at ×10, ×100… (a broken sensor or a repeating fault does not flood the log). */
  #logCounted(counts: Map<string, number>, prefix: string, key: string, log: (line: string) => void): void {
    const id = `${prefix}: ${key}`;
    const count = (counts.get(id) ?? 0) + 1;
    counts.set(id, count);
    if (count === 1) log(id);
    else if (Number.isInteger(Math.log10(count))) log(`${id} (×${String(count)})`);
  }

  #interpret(effect: Effect, now: number): void {
    switch (effect.type) {
      case 'Show':
        this.#show(effect, now);
        return;
      case 'Fx':
        // An end already past ends that mark now (D-33: the core cuts the switch cover short when a poof is left early).
        if (effect.untilMs !== null && effect.untilMs <= now) {
          if (this.#fx.delete(effect.mark)) this.#frameDirty = true;
          return;
        }
        this.#fx.set(effect.mark, effect.untilMs);
        this.#frameDirty = true;
        return;
      case 'SetHitThrough': {
        const win = this.#deps.stage();
        if (win) this.#applyHitThrough(win);
        return;
      }
      case 'OpenMenu':
        if (!(this.#deps.openMenu?.(effect.x, effect.y) ?? false)) this.#queue.push(stepWith({ type: 'menu-closed' }));
        return;
      case 'LoadCharacter':
        this.#load(effect.id);
        return;
      case 'CommitSwitch':
        this.#commit(effect.id);
        return;
      case 'AbortSwitch':
        console.warn(`[switch] ${effect.id}: ${effect.reason}`);
        if (effect.reason !== 'superseded') this.#switchFailed = effect.id;
        if (this.#ready?.pack.id === effect.id) this.#ready = undefined;
        if (this.#incoming?.key === effect.id) {
          this.#incoming = undefined;
          this.#pushCharacters();
        }
        return;
      case 'PersistMood':
        this.#deps.moods?.persist(effect.id, effect.mood);
        return;
      case 'PersistActive':
        this.#deps.persistActive?.(effect.id);
        return;
      case 'SetSensing':
        this.#sensing?.({ desktop: effect.desktop, idle: effect.idle });
        return;
      case 'EndChat':
        // The core ended the chat (hidden / switch / away): the chat controller aborts the turn and hides the bubble,
        // idempotently (a refused open re-emits it) and whatever the order with the bubble's own open / close IPC.
        this.#deps.endChat?.(effect.reason);
        return;
      case 'Notice':
        this.#deps.notice?.(effect.notice);
        return;
      case 'PersistWelcomed':
        this.#deps.persistWelcomed?.();
        return;
      case 'Rejected':
        this.#logCounted(this.#rejected, `[core] rejected ${effect.event}`, effect.reason, console.warn);
        return;
    }
  }

  /**
   * A new pose: the anim the pack plays for it (manifest fallbacks, so a pack without `walk` / `turn` shows its
   * fallback and never freezes), stamped `sinceMs = now`; marks that last "until the next Show" end here.
   */
  #show({ anim, facing, playback, motion }: ShowEffect, now: number): void {
    const manifest = this.#characters()[0]?.pack.manifest;
    const drawn = manifest ? resolveAnim(anim, manifest) : undefined;
    for (const [mark, until] of this.#fx) if (until === null) this.#fx.delete(mark);
    this.#shownPose = {
      anim: drawn ?? anim,
      facing,
      playback,
      motion,
      sinceMs: now,
      // `#core` is already the state this `Show` came from (`#step` sets it before interpreting).
      rest: restOf(this.#core?.pos.surface.kind ?? 'floor', manifest?.animations[drawn ?? anim]),
    };
    this.#frameDirty = true;
  }

  /**
   * Pushes the snapshot when this dispatch changed it (expired marks pruned); nothing before the first `Show`.
   * `visible` is the core's `hidden` only (M1-26, whatever hid it): a change of it alone is a change of the snapshot.
   */
  #pushFrame(): void {
    const visible = this.#core?.behavior.kind !== 'hidden';
    // Nothing new: no pose change, and either nothing pushed yet (a visibility flip has no pose to carry) or same flag.
    if (!this.#frameDirty && (this.#frame === undefined || this.#frame.visible === visible)) return;
    this.#frameDirty = false;
    const pose = this.#shownPose;
    const key = this.#characters()[0]?.key;
    if (!pose || key === undefined) return;
    const now = this.#deps.now();
    for (const [mark, until] of this.#fx) if (until !== null && until <= now) this.#fx.delete(mark);
    this.#seq += 1;
    const { motion, ...fields } = pose;
    const frame: FrameState = {
      seq: this.#seq,
      key,
      ...fields,
      // The contract's arrays are mutable; the core's are readonly (same data, copied once per snapshot).
      motion: motion.kind === 'path' ? { ...motion, segments: [...motion.segments] } : motion,
      fx: [...this.#fx].map(([mark, untilMs]) => ({ mark, untilMs })),
      visible,
    };
    this.#frame = frame;
    sendEvent(this.#targets, 'stage', CHANNEL.stageFrameState, frame);
  }

  /** `LoadCharacter`: the stage builds the target's atlas (`incoming`) and reports `stage:loaded`. */
  #load(id: CharacterId): void {
    this.#switchFailed = undefined;
    // The core's pending target is `id` from now on: an earlier one can no longer commit.
    this.#ready = undefined;
    const primary = this.#characters()[0];
    if (primary?.pack.id === id) {
      // A request back to the one on stage: its atlas is already there.
      this.#ready = primary;
      this.#queue.push(
        stepWith({
          type: 'character-loaded',
          id,
          ok: true,
          anims: Object.keys(primary.pack.manifest.animations),
        }),
      );
      return;
    }
    const pack = this.#deps.pack?.(id);
    if (!pack) {
      console.warn(`[switch] ${id}: no such pack`);
      this.#queue.push(stepWith({ type: 'character-loaded', id, ok: false }));
      return;
    }
    this.#incoming = { key: pack.id, pack };
    this.#pushCharacters();
  }

  /**
   * `stage:loaded`: only the pending switch target counts (the contract only shapes the key, plan M1-30), and only its
   * first report: once accepted (`#ready` is that target) repeats are ignored, so a renderer cannot step the core per
   * message or undo an accepted `ok: true` with a later `ok: false` (M1-26 security review).
   */
  #onLoaded(key: string, ok: boolean): void {
    const incoming = this.#incoming;
    if (incoming?.key !== key || this.#ready === incoming) return;
    if (!ok) {
      this.#incoming = undefined;
      this.#pushCharacters();
      this.#dispatch({
        type: 'character-loaded',
        id: incoming.pack.id,
        ok: false,
      });
      return;
    }
    const anims = Object.keys(incoming.pack.manifest.animations);
    this.#ready = incoming;
    this.#dispatch({
      type: 'character-loaded',
      id: incoming.pack.id,
      ok: true,
      anims,
    });
  }

  /**
   * `CommitSwitch`: the old character's `PersistMood` (emitted just before) is written now, the target becomes the one
   * on stage. The scale is kept unless the new pack sizes differently (then its preset scale, and a new world).
   * The core commits only what main reported loaded (`#ready`); anything else is a core bug, and main and core would
   * disagree on who is on stage: the core is rebuilt for the character on stage (with its stored mood) and the rest
   * of the step is dropped (`#step`), so nothing of the phantom switch is persisted.
   */
  #commit(id: CharacterId): void {
    this.#deps.moods?.flush();
    const ready = this.#ready;
    this.#ready = undefined;
    if (ready?.pack.id !== id) {
      console.error(`[switch] ${id}: committed but never loaded; core reset`);
      this.#core = undefined;
      this.#incoming = undefined;
      this.#ensureCore();
      this.#pushCharacters();
      return;
    }
    const before = this.#sizing();
    this.#committed = ready;
    this.#incoming = undefined;
    const after = this.#sizing();
    if (before?.frameH !== after?.frameH || before?.refH !== after?.refH) {
      this.#scale = this.#presetScale(this.#preset);
      this.#queue.push(stepWith({ type: 'world', world: this.#world() }));
    }
    this.#pushCharacters();
    this.#deps.onCommit?.(ready.pack);
  }
}

/** `event` through the engine. */
const stepWith =
  (event: CoreEvent): CoreStep =>
  (core, now) =>
    step(core, event, now);

/** The rate gate of `role` in `gates`, created on first use. */
function gateOf(
  gates: Map<WindowRole, RateGate>,
  role: WindowRole,
  rate: { readonly hz: number; readonly burst: number },
): RateGate {
  let gate = gates.get(role);
  if (!gate) {
    gate = new RateGate(rate.hz, rate.burst);
    gates.set(role, gate);
  }
  return gate;
}

/** Whether `a` repeats `b` exactly (`drag-end` / `pointer-leave` only; every other kind counts as new). */
function sameInput(a: StageInput, b: StageInput | undefined): boolean {
  if (b?.kind !== a.kind) return false;
  if (a.kind === 'pointer-leave') return true;
  return a.kind === 'drag-end' && b.kind === 'drag-end' && a.x === b.x && a.y === b.y && a.vx === b.vx && a.vy === b.vy;
}
