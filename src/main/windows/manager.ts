// Window lifecycle (SPEC §3.1, rules/main.md): stage always alive, chat lazy and hidden on close, settings and the
// radial menu (ADR 015) created and destroyed each time. All windows come from the hardened factory in secure.ts.
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import type { WindowRole } from '../../shared/windows.ts';
import type { PathContext } from './paths.ts';
import { createSecureWindow } from './secure.ts';

const CHAT_WINDOW = { width: 360, height: 480, title: 'Pixmates', autoHideMenuBar: true } as const;
const SETTINGS_WINDOW = { width: 640, height: 520, title: 'Pixmates', autoHideMenuBar: true } as const;
/**
 * The radial menu (ADR 015): transparent, frameless, out of the taskbar, fixed in place, always on top; focusable
 * (unlike the stage) so Esc and focus loss reach it.
 */
export const MENU_WINDOW_OPTIONS = {
  transparent: true,
  backgroundColor: '#00000000',
  frame: false,
  resizable: false,
  movable: false,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  skipTaskbar: true,
  hasShadow: false,
  alwaysOnTop: true,
  focusable: true,
  title: 'Pixmates',
} as const satisfies BrowserWindowConstructorOptions;

export interface MenuBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the menu window's owner (`main/menu/service.ts`) hears about it. */
export interface MenuHooks {
  /** Shown, raised and focused (`ready-to-show`): the open latency ends here. */
  readonly onReady: () => void;
  /** The page loaded (`did-finish-load`): time to push `menu:state`. */
  readonly onLoad: () => void;
  /** Destroyed, for whatever reason (blur, Esc, `closeMenu`, quit); once per window. */
  readonly onClosed: () => void;
}

export class WindowManager {
  readonly #paths: PathContext;
  readonly #stageOptions: () => Omit<BrowserWindowConstructorOptions, 'webPreferences' | 'show'>;
  #stage: BrowserWindow | undefined;
  #chat: BrowserWindow | undefined;
  #settings: BrowserWindow | undefined;
  #menu: BrowserWindow | undefined;
  #quitting = false;

  constructor(
    paths: PathContext,
    stageOptions: () => Omit<BrowserWindowConstructorOptions, 'webPreferences' | 'show'>,
  ) {
    this.#paths = paths;
    this.#stageOptions = stageOptions;
  }

  /** The window that currently owns a role, if alive. Used by the IPC sender check. */
  windowOf(role: WindowRole): BrowserWindow | undefined {
    const win = this.#slot(role);
    return win !== undefined && !win.isDestroyed() ? win : undefined;
  }

  #slot(role: WindowRole): BrowserWindow | undefined {
    switch (role) {
      case 'stage':
        return this.#stage;
      case 'chat':
        return this.#chat;
      case 'settings':
        return this.#settings;
      case 'menu':
        return this.#menu;
    }
  }

  createStage(): BrowserWindow {
    const existing = this.windowOf('stage');
    if (existing) return existing;
    const win = createSecureWindow({ role: 'stage', paths: this.#paths, window: this.#stageOptions() });
    win.once('ready-to-show', () => {
      win.showInactive();
    });
    win.on('closed', () => {
      this.#stage = undefined;
    });
    this.#stage = win;
    return win;
  }

  showChat(): void {
    let win = this.windowOf('chat');
    if (!win) {
      win = createSecureWindow({ role: 'chat', paths: this.#paths, window: CHAT_WINDOW });
      const created = win;
      created.on('close', (event) => {
        // Lazy and kept: closing only hides it, except when the app quits.
        if (this.#quitting) return;
        event.preventDefault();
        created.hide();
      });
      created.on('closed', () => {
        this.#chat = undefined;
      });
      created.once('ready-to-show', () => {
        created.show();
      });
      this.#chat = created;
      return;
    }
    win.show();
    win.focus();
  }

  showSettings(): void {
    const existing = this.windowOf('settings');
    if (existing) {
      existing.show();
      existing.focus();
      return;
    }
    const win = createSecureWindow({ role: 'settings', paths: this.#paths, window: SETTINGS_WINDOW });
    win.once('ready-to-show', () => {
      win.show();
    });
    win.on('closed', () => {
      this.#settings = undefined;
    });
    this.#settings = win;
  }

  /**
   * Opens the radial menu window at `bounds` (screen DIP); false while one is still open. It is raised above the stage
   * (`screen-saver` + `moveTop`) and focused once ready, and destroyed on focus loss, on Esc, or when it never got focus
   * (ADR 015); Esc is taken in main until the page loads, so a page that never loads still closes.
   */
  openMenu(bounds: MenuBounds, hooks: MenuHooks): boolean {
    if (this.windowOf('menu')) return false;
    const win = createSecureWindow({ role: 'menu', paths: this.#paths, window: { ...MENU_WINDOW_OPTIONS, ...bounds } });
    let focusCheck: ReturnType<typeof setTimeout> | undefined;
    win.once('ready-to-show', () => {
      // Bounds again, as the stage does: at 125 % the constructor rounds the DIP size to whole physical px (490 → 492)
      // and this pins the window to the placement the anchor was computed for.
      win.setBounds(bounds);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.moveTop();
      win.focus();
      // Blur and Esc both need focus: a menu that shows without it (foreground lock, a click elsewhere before
      // ready-to-show) would never close. Checked one tick later, not at once: activation messages from `focus()` are
      // then handled, so a slow activation is not mistaken for a refusal; a focus lost after that is a `blur`.
      focusCheck = setTimeout(() => {
        focusCheck = undefined;
        if (!win.isDestroyed() && !win.isFocused()) win.destroy();
      }, 0);
      hooks.onReady();
    });
    win.on('blur', () => {
      win.destroy();
    });
    // Esc until the page has loaded (one that never loads still closes); after that the page owns Esc, which closes
    // the gallery first and else sends `menu:action close` (M1-31). Blur still closes a page that stopped answering.
    let pageLoaded = false;
    win.webContents.on('before-input-event', (event, input) => {
      if (pageLoaded || input.type !== 'keyDown' || input.key !== 'Escape') return;
      event.preventDefault();
      win.destroy();
    });
    win.webContents.on('did-finish-load', () => {
      pageLoaded = true;
      hooks.onLoad();
    });
    // A crashed or hung page can no longer close itself (it owns Esc after load), and the transparent topmost window
    // would keep taking clicks over its whole square: destroy it.
    win.webContents.on('render-process-gone', () => {
      win.destroy();
    });
    win.on('unresponsive', () => {
      win.destroy();
    });
    win.on('closed', () => {
      if (focusCheck !== undefined) clearTimeout(focusCheck);
      if (this.#menu === win) this.#menu = undefined;
      hooks.onClosed();
    });
    this.#menu = win;
    return true;
  }

  /** The menu window's web contents, for `menu:state` pushes. */
  menuContents(): BrowserWindow['webContents'] | undefined {
    return this.windowOf('menu')?.webContents;
  }

  /** Destroys the menu window, if one is open (its `onClosed` runs). */
  closeMenu(): void {
    this.windowOf('menu')?.destroy();
  }

  /** Called on `before-quit`: lets the chat window close for real, then destroys everything. */
  destroyAll(): void {
    this.#quitting = true;
    for (const role of ['menu', 'settings', 'chat', 'stage'] as const) this.windowOf(role)?.destroy();
  }
}
