// The radial menu's main side (plan M1-25, ADR 015): opens the window next to the character when the core asks
// (`OpenMenu`), closes it whenever the behaviour leaves `menu` (hidden, a fall, a drag, a switch on stage), tells the
// core when the window closes on its own (Esc, blur), pushes `menu:state` and acts on `menu:action`. It decides no
// behaviour: the core owns `menu`, this keeps the window in step with it.
import { MENU_ACTIONS, MENU_REOPEN_GAP_MS } from '../../content/menu.ts';
import type { CharacterId, CoreState } from '../../core/types.ts';
import { CHANNEL } from '../../shared/ipc.ts';
import type { CharacterPack } from '../characters/registry.ts';
import { sendEvent, type IpcRouter, type RendererTarget } from '../ipc/handle.ts';
import { RateGate } from '../stage/rate-gate.ts';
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
  /** Wall clock (`Date.now`) for the re-open gap. */
  readonly now: () => number;
  /** Monotonic clock (`performance.now`) for the open latency. */
  readonly clock: () => number;
  readonly hideStage: () => void;
  readonly showSettings: () => void;
  /** Open latency, ms from `OpenMenu` to `ready-to-show` (dev log). */
  readonly onLatency?: (ms: number) => void;
}

interface OpenMenu {
  readonly placement: MenuPlacement;
  readonly since: number;
  loaded: boolean;
  /** The last `menu:state` pushed, serialised (pushed again only when it changes). */
  pushed: string | undefined;
}

export class MenuService {
  readonly #deps: MenuServiceDeps;
  readonly #actions = new RateGate(MENU_ACTIONS.hz, MENU_ACTIONS.burst);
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
    const state: OpenMenu = { placement, since, loaded: false, pushed: undefined };
    const opened = this.#deps.windows.openMenu(placement.bounds, {
      onReady: () => {
        this.#deps.onLatency?.(this.#deps.clock() - since);
      },
      onLoad: () => {
        if (this.#open !== state) return;
        state.loaded = true;
        state.pushed = undefined; // a (re)loaded page knows nothing
        this.#push();
      },
      onClosed: () => {
        if (this.#open !== state) return;
        this.#open = undefined;
        this.#lastChange = this.#deps.now();
        this.#deps.stage.menuClosed();
      },
    });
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
      if (this.#disposed || !this.#open || !this.#actions.pass(this.#deps.now())) return;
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
    const state = menuState({
      characters: this.#deps.gallery(),
      current,
      switching: this.#deps.stage.menuSwitch,
      canSwitch: this.#deps.switchable().length > 0,
      anchor: open.placement.anchor,
    });
    if (!state) return;
    const serialised = JSON.stringify(state);
    if (serialised === open.pushed) return;
    if (sendEvent(() => this.#deps.windows.menuContents(), 'menu', CHANNEL.menuState, state)) open.pushed = serialised;
  }
}
