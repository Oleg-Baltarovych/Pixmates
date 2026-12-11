// Window lifecycle (SPEC §3.1, rules/main.md): stage always alive; the chat bubble (ADR 017) created lazily, hidden on
// close and destroyed by its controller (`chat/controller.ts`) after `CHAT_KEEP_HIDDEN_MS`; settings and the radial
// menu (ADR 015) created and destroyed each time. All windows come from the hardened factory in secure.ts.
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { CHANNEL, type SettingsSection } from '../../shared/ipc.ts';
import type { WindowRole } from '../../shared/windows.ts';
import { sendEvent } from '../ipc/handle.ts';
import type { PathContext } from './paths.ts';
import { createSecureWindow } from './secure.ts';

/**
 * The chat bubble (ADR 017 §1): transparent, frameless, out of the taskbar, fixed where its controller puts it, always
 * on top, focusable (it has a text field). Bounds come from `chat/placement.ts`.
 */
export const CHAT_WINDOW_OPTIONS = {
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
/**
 * `--compat-mode` (ADR 017 §1): GPUs that draw black instead of transparency get an opaque bubble window (the page fills
 * it and drops the tail, `chat:state.opaque`); the colour shows only before the first paint.
 */
export const CHAT_OPAQUE_OPTIONS = {
  transparent: false,
  backgroundColor: '#fffaf0',
} as const satisfies BrowserWindowConstructorOptions;
/**
 * The settings window (D-37, M2-23): an ordinary framed window, sized for the 230-DIP nav + the AI section's two-column
 * rows (UI-GUIDE §3); narrower, the rows stack.
 */
const SETTINGS_WINDOW = {
  width: 920,
  height: 720,
  minWidth: 560,
  minHeight: 420,
  title: 'Pixmates',
  autoHideMenuBar: true,
} as const satisfies BrowserWindowConstructorOptions;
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

/** What the chat window's owner (`chat/controller.ts`) hears about it. */
export interface ChatHooks {
  readonly onReady: () => void;
  readonly onLoad: () => void;
  /** Alt+F4, the system close, or Esc before the page loaded: the owner hides it (the close itself is prevented). */
  readonly onCloseRequest: () => void;
  /** Destroyed, for whatever reason; once per window. */
  readonly onClosed: () => void;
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
  /** The settings page finished loading (its `settings:show-section` listener is up). */
  #settingsLoaded = false;
  /** A section asked for before the settings page loaded. */
  #pendingSection: SettingsSection | undefined;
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

  /**
   * Creates the hidden chat bubble at `bounds` (screen DIP); false while one exists. Its owner shows, moves, hides and
   * destroys it. The close is always turned into a request (the owner hides) except at quit; Esc is main's only until
   * the page loads (then the page owns it, M2-21); a crashed or hung page is destroyed (a transparent topmost window
   * would keep taking clicks).
   */
  createChat(bounds: MenuBounds, opaque: boolean, hooks: ChatHooks): boolean {
    if (this.windowOf('chat')) return false;
    const options = opaque ? { ...CHAT_WINDOW_OPTIONS, ...CHAT_OPAQUE_OPTIONS } : CHAT_WINDOW_OPTIONS;
    const win = createSecureWindow({ role: 'chat', paths: this.#paths, window: { ...options, ...bounds } });
    win.once('ready-to-show', () => {
      // Bounds again: at 125 % the constructor rounds the DIP size to whole physical px (as the menu does).
      win.setBounds(bounds);
      hooks.onReady();
    });
    win.on('close', (event) => {
      if (this.#quitting) return;
      event.preventDefault();
      hooks.onCloseRequest();
    });
    let pageLoaded = false;
    win.webContents.on('before-input-event', (event, input) => {
      if (pageLoaded || input.type !== 'keyDown' || input.key !== 'Escape') return;
      event.preventDefault();
      hooks.onCloseRequest();
    });
    win.webContents.on('did-finish-load', () => {
      pageLoaded = true;
      hooks.onLoad();
    });
    win.webContents.on('render-process-gone', () => {
      win.destroy();
    });
    win.on('unresponsive', () => {
      win.destroy();
    });
    win.on('closed', () => {
      if (this.#chat === win) this.#chat = undefined;
      hooks.onClosed();
    });
    this.#chat = win;
    return true;
  }

  /** Shows the chat bubble above the stage and focuses it. */
  showChat(): void {
    const win = this.windowOf('chat');
    if (!win) return;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.moveTop();
    win.focus();
  }

  /** Shows the chat bubble above the stage without focus (the notice bubble, M4-17): typing elsewhere goes on. */
  showChatInactive(): void {
    const win = this.windowOf('chat');
    if (!win) return;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.showInactive();
    win.moveTop();
  }

  /** Moves the chat bubble (screen DIP). */
  placeChat(bounds: MenuBounds): void {
    this.windowOf('chat')?.setBounds(bounds);
  }

  hideChat(): void {
    this.windowOf('chat')?.hide();
  }

  destroyChat(): void {
    this.windowOf('chat')?.destroy();
  }

  /**
   * Opens or focuses the settings window; `section` (M2-23 review, the chat's «Open memory») is pushed as
   * `settings:show-section` once the page has loaded (at once when it already has).
   */
  showSettings(section?: SettingsSection): void {
    const existing = this.windowOf('settings');
    if (existing) {
      existing.show();
      existing.focus();
      if (section !== undefined) {
        if (this.#settingsLoaded) this.#showSection(section);
        else this.#pendingSection = section;
      }
      return;
    }
    const win = createSecureWindow({ role: 'settings', paths: this.#paths, window: SETTINGS_WINDOW });
    this.#settingsLoaded = false;
    this.#pendingSection = section;
    win.once('ready-to-show', () => {
      win.show();
    });
    win.webContents.on('did-finish-load', () => {
      this.#settingsLoaded = true;
      const pending = this.#pendingSection;
      this.#pendingSection = undefined;
      if (pending !== undefined) this.#showSection(pending);
    });
    win.on('closed', () => {
      this.#settings = undefined;
      this.#settingsLoaded = false;
      this.#pendingSection = undefined;
    });
    this.#settings = win;
  }

  #showSection(section: SettingsSection): void {
    sendEvent((role) => this.windowOf(role)?.webContents, 'settings', CHANNEL.settingsShowSection, { section });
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
