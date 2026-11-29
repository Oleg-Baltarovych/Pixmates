// Stage controller (plan M0-06, M1-22): feeds input and sensor reports into the core, wakes it on its `wakeAt` with one
// timer, and interprets every effect it returns: `stage:frame-state` snapshots, click-through, the switch's pack
// loading, persistence and sensor cadence. Owns the overlay geometry, the integer sprite scale (D-10) and the layer
// mode (D-9). It decides no behaviour: the core does.
import type { BrowserWindow, BrowserWindowConstructorOptions, Display } from 'electron';
import { POINTER_SAMPLES } from '../../content/cursor.ts';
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
import { step, wakeAtOf } from '../../core/behavior/engine.ts';
import type {
  CharacterId,
  CoreEvent,
  CoreState,
  DesktopWindow,
  Effect,
  FxMark,
  Layer,
  MoodState,
  PointerInput,
  PowerState,
  World,
} from '../../core/types.ts';
import { CHANNEL, type PayloadOf, type StageAnimation, type StageInput } from '../../shared/ipc.ts';
import { resolveAnim, type Manifest } from '../../shared/pack.ts';
import type { WindowRole } from '../../shared/windows.ts';
import { sendEvent, type EventTargets, type IpcRouter } from '../ipc/handle.ts';
import type { CharacterPack } from '../characters/registry.ts';
import type { StageCharacter } from '../characters/selection.ts';
import { WakeScheduler } from '../scheduler/scheduler.ts';
import { RateGate } from './rate-gate.ts';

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
  /** `PersistMood`: buffered, written debounced (`MOOD_FLUSH_MS`). */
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
   * `OpenMenu` at (x, y) overlay DIP: true when the radial menu window opened. False / absent (no menu window until
   * M1-25) → the core is told the menu closed, so it never waits in `menu` for a window that does not exist.
   */
  readonly openMenu?: (x: number, y: number) => boolean;
}

type FrameState = PayloadOf<'stage:frame-state'>;
type ShowEffect = Extract<Effect, { type: 'Show' }>;
/** The last `Show` as the stage draws it: the anim resolved through the manifest fallbacks, stamped at its `now`. */
type Shown = Omit<ShowEffect, 'type'> & { readonly sinceMs: number };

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
  /** Events raised while effects are interpreted (a refused load, a menu that cannot open) run after them, in order. */
  readonly #queue: CoreEvent[] = [];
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
  #shownPose: Shown | undefined;
  /** Live marks: absolute end (main's clock) or null = until the next `Show` or hide (core `Fx` contract). */
  readonly #fx = new Map<FxMark, number | null>();
  #frameDirty = false;
  #seq = 0;
  /** The last snapshot pushed; re-pushed as is on `did-finish-load` (a reloaded stage resumes where it was). */
  #frame: FrameState | undefined;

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

  get preset(): SizePreset {
    return this.#preset;
  }
  get scale(): number {
    return this.#scale;
  }
  get layer(): LayerMode {
    return this.#layer;
  }
  /** Read-only view of the core state (diagnostics, tests); main never edits it. */
  get core(): CoreState | undefined {
    return this.#core;
  }

  register(ipc: IpcRouter): void {
    ipc.on(CHANNEL.stageHit, ({ overOpaque }) => {
      // A hidden stage draws nothing, so nothing on it is opaque (a late or forged hit must not capture the mouse).
      this.#dispatch({ type: 'input', input: { kind: 'hover', overOpaque: overOpaque && this.#shown } });
    });
    ipc.on(CHANNEL.stageInput, (input, role) => {
      if (input.kind === 'pointer' && !this.#gateOf(role).pass(this.#deps.now())) return;
      this.#dispatch({ type: 'input', input: this.#pointerInput(input) });
    });
    ipc.on(CHANNEL.stageLoaded, ({ key, ok }) => {
      this.#onLoaded(key, ok);
    });
  }

  #gateOf(role: WindowRole): RateGate {
    let gate = this.#pointerGates.get(role);
    if (!gate) {
      gate = new RateGate(POINTER_SAMPLES.hz, POINTER_SAMPLES.burst);
      this.#pointerGates.set(role, gate);
    }
    return gate;
  }

  /** Stage input as the core takes it; a right-click opens the menu at the cursor main reads, in overlay DIP. */
  #pointerInput(input: StageInput): PointerInput {
    if (input.kind !== 'context-menu') return input;
    // The stage covers one display's work area (`display()`); if multi-monitor arrives, `display()` must return the
    // display the stage is on, or this point lands on the wrong screen.
    const cursor = this.#deps.cursor();
    const { workArea } = this.#deps.display();
    return {
      kind: 'context-menu',
      x: cursor.x - workArea.x,
      y: cursor.y - workArea.y,
    };
  }

  /** Called once the stage window exists: click-through on, layer, scale. */
  attach(win: BrowserWindow): void {
    // Display metrics exist only after app ready, so the first scale is computed here, not in the constructor.
    this.#scale = this.#presetScale(this.#preset);
    this.#attached = true;
    this.#ensureCore();
    this.#applyHitThrough(win);
    this.#applyLayer(win);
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

  /** Switch to `id` (tray, menu, hotkey): it arrives with its stored mood; the core runs the transition. */
  requestSwitch(id: CharacterId): void {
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

  /** Quit: no timer left, no sensor sink. The core is not stepped again. */
  dispose(): void {
    this.#scheduler.dispose();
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
    // The FX atlas joins once its host serves it (M1-24) and the stage draws marks (M1-29).
    const payload = {
      entries,
      fx: null,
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
    this.#queue.push(event);
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (let next = this.#queue.shift(); next; next = this.#queue.shift()) this.#step(next);
    } finally {
      this.#draining = false;
      this.#queue.length = 0;
    }
    this.#pushFrame();
  }

  #step(event: CoreEvent): void {
    const core = this.#ensureCore();
    if (!core) return;
    const now = this.#deps.now();
    const result = step(core, event, now);
    this.#core = result.state;
    for (const effect of result.effects) this.#interpret(effect, now);
    // A hidden character shows nothing: its marks end with it (`Fx{untilMs: null}` lasts until hidden).
    if (result.state.behavior.kind === 'hidden') this.#fx.clear();
    this.#scheduler.schedule(result.wakeAt);
  }

  #interpret(effect: Effect, now: number): void {
    switch (effect.type) {
      case 'Show':
        this.#show(effect, now);
        return;
      case 'Fx':
        // An end already past adds nothing.
        if (effect.untilMs !== null && effect.untilMs <= now) return;
        this.#fx.set(effect.mark, effect.untilMs);
        this.#frameDirty = true;
        return;
      case 'SetHitThrough': {
        const win = this.#deps.stage();
        if (win) this.#applyHitThrough(win);
        return;
      }
      case 'OpenMenu':
        if (!(this.#deps.openMenu?.(effect.x, effect.y) ?? false)) this.#queue.push({ type: 'menu-closed' });
        return;
      case 'LoadCharacter':
        this.#load(effect.id);
        return;
      case 'CommitSwitch':
        this.#commit(effect.id);
        return;
      case 'AbortSwitch':
        console.warn(`[switch] ${effect.id}: ${effect.reason}`);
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
      case 'Rejected': {
        const key = `${effect.event}: ${effect.reason}`;
        const count = (this.#rejected.get(key) ?? 0) + 1;
        this.#rejected.set(key, count);
        if (count === 1) console.warn(`[core] rejected ${key}`);
        else if (Number.isInteger(Math.log10(count))) console.warn(`[core] rejected ${key} (×${String(count)})`);
        return;
      }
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
    };
    this.#frameDirty = true;
  }

  /** Pushes the snapshot when this dispatch changed it (expired marks pruned); nothing before the first `Show`. */
  #pushFrame(): void {
    if (!this.#frameDirty) return;
    this.#frameDirty = false;
    const pose = this.#shownPose;
    const key = this.#characters()[0]?.key;
    if (!pose || key === undefined) return;
    const now = this.#deps.now();
    for (const [mark, until] of this.#fx) if (until !== null && until <= now) this.#fx.delete(mark);
    this.#seq += 1;
    const { motion, ...rest } = pose;
    const frame: FrameState = {
      seq: this.#seq,
      key,
      ...rest,
      // The contract's arrays are mutable; the core's are readonly (same data, copied once per snapshot).
      motion: motion.kind === 'path' ? { ...motion, segments: [...motion.segments] } : motion,
      fx: [...this.#fx].map(([mark, untilMs]) => ({ mark, untilMs })),
    };
    this.#frame = frame;
    sendEvent(this.#targets, 'stage', CHANNEL.stageFrameState, frame);
  }

  /** `LoadCharacter`: the stage builds the target's atlas (`incoming`) and reports `stage:loaded`. */
  #load(id: CharacterId): void {
    const primary = this.#characters()[0]?.pack;
    if (primary?.id === id) {
      // A request back to the one on stage: its atlas is already there.
      this.#queue.push({
        type: 'character-loaded',
        id,
        ok: true,
        anims: Object.keys(primary.manifest.animations),
      });
      return;
    }
    const pack = this.#deps.pack?.(id);
    if (!pack) {
      console.warn(`[switch] ${id}: no such pack`);
      this.#queue.push({ type: 'character-loaded', id, ok: false });
      return;
    }
    this.#incoming = { key: pack.id, pack };
    this.#pushCharacters();
  }

  /** `stage:loaded`: only the pending switch target counts (the contract only shapes the key, plan M1-30). */
  #onLoaded(key: string, ok: boolean): void {
    const incoming = this.#incoming;
    if (incoming?.key !== key) return;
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
   */
  #commit(id: CharacterId): void {
    this.#deps.moods?.flush();
    const pack = this.#incoming?.key === id ? this.#incoming.pack : this.#deps.pack?.(id);
    if (!pack) {
      console.error(`[switch] ${id}: committed without a pack`);
      return;
    }
    const before = this.#sizing();
    this.#committed = { key: pack.id, pack };
    this.#incoming = undefined;
    const after = this.#sizing();
    if (before?.frameH !== after?.frameH || before?.refH !== after?.refH) {
      this.#scale = this.#presetScale(this.#preset);
      this.#queue.push({ type: 'world', world: this.#world() });
    }
    this.#pushCharacters();
  }
}
