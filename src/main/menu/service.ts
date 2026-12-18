// The radial menu's main side (plan M1-25, ADR 015): opens the window next to the character when the core asks
// (`OpenMenu`), closes it whenever the behaviour leaves `menu` (hidden, a fall, a drag, a switch on stage), tells the
// core when the window closes on its own (Esc, blur), pushes `menu:state` and acts on `menu:action`. It decides no
// behaviour: the core owns `menu`, this keeps the window in step with it.
import { MENU_ACTIONS, MENU_REOPEN_GAP_MS } from '../../content/menu.ts';
import type { CharacterId, CoreState } from '../../core/types.ts';
import { CHANNEL } from '../../shared/ipc.ts';
import type { CharacterPack } from '../characters/registry.ts';
import type { Locale } from '../i18n.ts';
import { sendEvent, type IpcRouter, type RendererTarget } from '../ipc/handle.ts';
import { RateGate } from '../../shared/rate-gate.ts';
import type { MenuBounds, MenuHooks } from '../windows/manager.ts';
import { menuPlacement, type MenuPlacement, type Rect } from './placement.ts';
import { menuState, type MenuSwitching } from './state.ts';

export interface MenuServiceDeps {
  readonly windows: {
    openMenu(bounds: MenuBounds, hooks: MenuHooks): boolean;
    closeMenu(): void;
    menuContents(): RendererTarget | undefined;
  };
  readonly stage: {
    readonly core: CoreState | undefined;
    readonly active: CharacterId | undefined;
    readonly menuSwitch: MenuSwitching;
    menuClosed(): void;
    requestSwitch(id: CharacterId): void;
  };
  /** The stage display's work area, screen DIP. */
  readonly workArea: () => Rect;
  /** Gallery candidates in switch order, the active character included. */
  readonly gallery: () => readonly CharacterPack[];
  /** Registered switch targets (`switchTargets`: none in the dev lineup); a `switch` action must name one of them. */
  readonly switchable: () => readonly CharacterId[];
  /** The interface language now (`LocaleService.current`, D-61); the menu gets it at each open. */
  readonly locale: () => Locale;
  /** Wall clock (`Date.now`) for the re-open gap. */
  readonly now: () => number;
  /** Monotonic clock (`performance.now`) for the open latency. */
  readonly clock: () => number;
  readonly hideStage: () => void;
  readonly showSettings: () => void;
  /** Open latency, ms from `OpenMenu` to `ready-to-show` (dev log). */
  readonly onLatency?: (ms: number) => void;
  /** Failure log (default `console.warn`): error names only. */
  readonly warn?: (message: string) => void;
}

/** What `menu:state` is built from; the state is rebuilt only when one of these changes. */
interface MenuInputs {
  readonly current: CharacterId;
  readonly switching: MenuSwitching;
  readonly switchable: readonly CharacterId[];
  readonly gallery: readonly CharacterPack[];
  readonly locale: Locale;
}

interface OpenMenu {
  readonly placement: MenuPlacement;
  readonly since: number;
  /** `menu:action` budget of this window (a new window starts with a full burst). */
  readonly actions: RateGate;
  loaded: boolean;
  /** The inputs of the last state built for this page; undefined = build (and push) on the next sync. */
  built: MenuInputs | undefined;
  /** The last `menu:state` pushed, serialised (pushed again only when it changes). */
  pushed: string | undefined;
}

export class MenuService {
  readonly #deps: MenuServiceDeps;
  #open: OpenMenu | undefined;
  /** Last open or close (wall clock): the re-open flood guard. */
  #lastChange = Number.NEGATIVE_INFINITY;
  #disposed = false;

  constructor(deps: MenuServiceDeps) {
    this.#deps = deps;
  }

  /** `OpenMenu` at (x, y) overlay DIP. False = nothing opened (the controller then tells the core `menu-closed`). */
  open(x: number, y: number): boolean {
    if (this.#disposed || this.#open) return false;
    const now = this.#deps.now();
    // A clock step back counts as past the gap (never blocks the menu until the clock catches up).
    if (now >= this.#lastChange && now - this.#lastChange < MENU_REOPEN_GAP_MS) return false;
    const placement = menuPlacement({ x, y }, this.#deps.workArea());
    const since = this.#deps.clock();
    const state: OpenMenu = {
      placement,
      since,
      actions: new RateGate(MENU_ACTIONS.hz, MENU_ACTIONS.burst),
      loaded: false,
      built: undefined,
      pushed: undefined,
    };
    let opened: boolean;
    try {
      opened = this.#deps.windows.openMenu(placement.bounds, {
        onReady: () => {
          this.#deps.onLatency?.(this.#deps.clock() - since);
        },
        onLoad: () => {
          if (this.#open !== state) return;
          state.loaded = true;
          state.built = undefined; // a (re)loaded page knows nothing
          state.pushed = undefined;
          this.#push();
        },
        onClosed: () => {
          if (this.#open !== state) return;
          this.#open = undefined;
          this.#lastChange = this.#deps.now();
          this.#deps.stage.menuClosed();
        },
      });
    } catch (error) {
      // Window construction failed: nothing opened, so the controller tells the core `menu-closed` (never stuck in
      // `menu`). The error name only: a message may carry paths.
      const name = error instanceof Error ? error.name : typeof error;
      (this.#deps.warn ?? console.warn)(`[menu] window failed to open: ${name}`);
      return false;
    }
    if (!opened) return false;
    this.#open = state;
    this.#lastChange = now;
    return true;
  }

  /** After every stage dispatch: close once the behaviour left `menu`, else push a changed state. */
  sync(): void {
    if (!this.#open) return;
    if (this.#deps.stage.core?.behavior.kind !== 'menu') {
      this.#deps.windows.closeMenu();
      return;
    }
    this.#push();
  }

  register(ipc: IpcRouter): void {
    ipc.on(CHANNEL.menuAction, (action) => {
      if (this.#disposed || !this.#open?.actions.pass(this.#deps.now())) return;
      switch (action.kind) {
        case 'switch':
          // The contract only shapes the key; it must be a registered switch target. The menu stays open: it shows
          // the load, and closes when the switch takes the stage (the behaviour leaves `menu`).
          if (this.#deps.switchable().includes(action.key)) this.#deps.stage.requestSwitch(action.key);
          return;
        case 'hide':
          this.#deps.windows.closeMenu();
          this.#deps.hideStage();
          return;
        case 'settings':
          this.#deps.windows.closeMenu();
          this.#deps.showSettings();
          return;
        case 'close':
          this.#deps.windows.closeMenu();
          return;
      }
    });
  }

  /** Quit: nothing opens or acts any more (the window itself goes with `WindowManager.destroyAll`). */
  dispose(): void {
    this.#disposed = true;
  }

  #push(): void {
    const open = this.#open;
    const current = this.#deps.stage.active;
    if (!open?.loaded || current === undefined) return;
    // Runs after every stage dispatch (pointer samples at 30 Hz): rebuild only when an input changed.
    const inputs: MenuInputs = {
      current,
      switching: this.#deps.stage.menuSwitch,
      switchable: this.#deps.switchable(),
      gallery: this.#deps.gallery(),
      locale: this.#deps.locale(),
    };
    if (open.built && sameInputs(open.built, inputs)) return;
    const state = menuState({
      characters: inputs.gallery,
      current,
      switching: inputs.switching,
      canSwitch: inputs.switchable.length > 0,
      anchor: open.placement.anchor,
      locale: inputs.locale,
    });
    if (!state) return;
    const serialised = JSON.stringify(state);
    if (serialised !== open.pushed) {
      if (!sendEvent(() => this.#deps.windows.menuContents(), 'menu', CHANNEL.menuState, state)) return;
      open.pushed = serialised;
    }
    open.built = inputs;
  }
}

const sameSwitching = (a: MenuSwitching, b: MenuSwitching): boolean =>
  a.kind === 'none' || b.kind === 'none' ? a.kind === b.kind : a.kind === b.kind && a.key === b.key;

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a === b || (a.length === b.length && a.every((item, i) => item === b[i]));

/** Same character, switch phase, targets and gallery packs (by identity: the registry keeps its pack objects). */
const sameInputs = (a: MenuInputs, b: MenuInputs): boolean =>
  a.current === b.current &&
  sameSwitching(a.switching, b.switching) &&
  sameItems(a.switchable, b.switchable) &&
  sameItems(a.gallery, b.gallery) &&
  a.locale === b.locale;
