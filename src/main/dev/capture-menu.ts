// Dev-only (unpackaged + `--capture-menu=<dir>`, plan M1-31): opens the radial menu page in a series of fixed states and
// captures only the menu window, composited over a light wallpaper (light Windows theme) and a dark one (dark theme), so
// the menu is reviewed without screenshotting the desktop. The window is the real page with the real preload and the
// menu window options, created at the placement `menuPlacement` gives for a right-click at the centre of the work area,
// at its bottom (the character on the taskbar) and in its bottom-left corner. It is not the manager's menu window: no
// blur / focus-loss close, and its `menu:action` messages are dropped by the IPC router (an unknown sender), so the
// core never sees them. It also logs the open latency of the real page: window construction → `ready-to-show` and →
// `did-finish-load` (ADR 015: pre-warm only if > 400 ms).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeImage, nativeTheme, screen, type BrowserWindow, type NativeImage } from 'electron';
import type { PayloadOf } from '../../shared/ipc.ts';
import { CHANNEL } from '../../shared/ipc-channels.ts';
import { sendEvent } from '../ipc/handle.ts';
import { menuPlacement, type Rect } from '../menu/placement.ts';
import type { MenuSwitching } from '../menu/state.ts';
import { MENU_WINDOW_OPTIONS } from '../windows/manager.ts';
import type { PathContext } from '../windows/paths.ts';
import { createSecureWindow } from '../windows/secure.ts';

type MenuState = PayloadOf<'menu:state'>;

const DELAY_MS = 4000;
/** After the state push (and the gallery key): the 220-ms open animation and the font loads are over. */
const SETTLE_MS = 900;
export const CAPTURE_WALLPAPERS = { light: [236, 240, 244], dark: [27, 31, 42] } as const;
/** Right-click point above the work-area bottom for a character on the taskbar (on its body, DIP). */
const ON_TASKBAR_DIP = 45;
const CORNER_X_DIP = 40;

type Spot = 'centre' | 'taskbar' | 'corner';
type Phase = 'enabled' | 'loading' | 'failed';

interface Shot {
  readonly spot: Spot;
  readonly phase: Phase;
  readonly gallery: boolean;
}

/** The 8 review combos (M1-31) — gallery closed/open × enabled/loading × light/dark, half centred, half on the
 * taskbar edge — plus a corner and a failed pack. Each shot runs in both themes. */
const SHOTS: readonly Shot[] = [
  { spot: 'centre', phase: 'enabled', gallery: false },
  { spot: 'centre', phase: 'loading', gallery: true },
  { spot: 'taskbar', phase: 'enabled', gallery: true },
  { spot: 'taskbar', phase: 'loading', gallery: false },
  { spot: 'corner', phase: 'enabled', gallery: false },
  { spot: 'taskbar', phase: 'failed', gallery: true },
];

export interface MenuCaptureDeps {
  readonly paths: PathContext;
  /** The stage display's work area (screen DIP). */
  readonly workArea: () => Rect;
  /** `menu:state` as main builds it for this anchor and switch phase; undefined when nothing can be shown. */
  readonly state: (anchor: MenuState['anchor'], switching: MenuSwitching) => MenuState | undefined;
}

export const captureWait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The display scales (percent) the chat and settings captures shoot at (M2-24); file names end in `-<scale>`. */
export const CAPTURE_SCALES = [100, 125] as const;
export type CaptureScale = (typeof CAPTURE_SCALES)[number];

/**
 * Makes `win` render as on a display at `scale` % (M2-24): page zoom = scale / the display's own scale factor, isolated
 * to this webContents (the default zoom mode would spread it to every window of the origin, the stage included).
 * Chromium implements the device scale factor as this same zoom, so the pixels match a real display at that scale.
 * Returns the zoom: window bounds in DIP times it keep the page's CSS size.
 */
export function zoomToScale(win: BrowserWindow, scale: CaptureScale): number {
  const zoom = scale / 100 / screen.getDisplayMatching(win.getBounds()).scaleFactor;
  win.webContents.setZoomMode('isolated');
  win.webContents.setZoomFactor(zoom);
  return zoom;
}

/** The whole window bitmap over a flat wallpaper colour (device px, premultiplied BGRA in, opaque PNG out). */
export function compositeOverWallpaper(image: NativeImage, rgb: readonly [number, number, number]): Buffer {
  const scaleFactor = image.getScaleFactors()[0] ?? 1;
  const bgra = image.toBitmap({ scaleFactor });
  const height = Math.round(image.getSize().height * scaleFactor);
  const width = Math.round(bgra.length / 4 / height);
  const out = Buffer.alloc(width * height * 4);
  const [r, g, b] = rgb;
  for (let i = 0; i < width * height * 4; i += 4) {
    const a = (bgra[i + 3] ?? 0) / 255;
    out[i] = Math.round((bgra[i] ?? 0) + b * (1 - a));
    out[i + 1] = Math.round((bgra[i + 1] ?? 0) + g * (1 - a));
    out[i + 2] = Math.round((bgra[i + 2] ?? 0) + r * (1 - a));
    out[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(out, { width, height }).toPNG();
}

interface Opened {
  readonly win: BrowserWindow;
  readonly readyMs: number;
  readonly loadMs: number;
}

/** A menu window at `bounds`, shown and focused once ready; resolves when it has shown and loaded. */
function openWindow(paths: PathContext, bounds: Rect): Promise<Opened> {
  const start = performance.now();
  const win = createSecureWindow({ role: 'menu', paths, window: { ...MENU_WINDOW_OPTIONS, ...bounds } });
  const ready = new Promise<number>((resolve) => {
    win.once('ready-to-show', () => {
      const ms = performance.now() - start;
      win.setBounds(bounds);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.moveTop();
      win.focus();
      resolve(ms);
    });
  });
  const loaded = new Promise<number>((resolve) => {
    win.webContents.once('did-finish-load', () => {
      resolve(performance.now() - start);
    });
  });
  return Promise.all([ready, loaded]).then(([readyMs, loadMs]) => ({ win, readyMs, loadMs }));
}

function anchorPoint(spot: Spot, area: Rect): { x: number; y: number } {
  switch (spot) {
    case 'centre':
      return { x: Math.round(area.width / 2), y: Math.round(area.height / 2) };
    case 'taskbar':
      return { x: Math.round(area.width / 2), y: Math.round(area.height - ON_TASKBAR_DIP) };
    case 'corner':
      return { x: CORNER_X_DIP, y: Math.round(area.height - ON_TASKBAR_DIP) };
  }
}

export function captureMenuForDev(deps: MenuCaptureDeps, dir: string): void {
  const run = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    const latency: { shot: string; readyMs: number; loadMs: number }[] = [];
    for (const shot of SHOTS) {
      for (const theme of ['light', 'dark'] as const) {
        nativeTheme.themeSource = theme;
        const area = deps.workArea();
        const placement = menuPlacement(anchorPoint(shot.spot, area), area);
        const probe = deps.state(placement.anchor, { kind: 'none' });
        // The switch target: the gallery's second cell (the first is the current character in switch order).
        const target = probe?.characters.find((cell) => cell.key !== probe.current)?.key;
        const switching: MenuSwitching =
          shot.phase === 'enabled' || target === undefined ? { kind: 'none' } : { kind: shot.phase, key: target };
        const state = deps.state(placement.anchor, switching);
        if (!state) {
          console.warn('[dev] menu capture: no menu state (no character on stage)');
          return;
        }
        const name = `menu-${shot.spot}-${shot.phase}-${shot.gallery ? 'gallery' : 'ring'}-${theme}`;
        const { win, readyMs, loadMs } = await openWindow(deps.paths, placement.bounds);
        latency.push({ shot: name, readyMs: Math.round(readyMs), loadMs: Math.round(loadMs) });
        // try/finally: a failed shot (capture, write) never leaves a topmost capture window behind.
        try {
          const push = (payload: MenuState): void => {
            sendEvent((role) => (role === 'menu' ? win.webContents : undefined), 'menu', CHANNEL.menuState, payload);
          };
          if (shot.gallery) {
            // As a user gets there: the gallery opens from the enabled switch item (Enter, as a key would), then the
            // switch it started loads or fails.
            push(probe ?? state);
            await captureWait(SETTLE_MS);
            win.webContents.focus();
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
            win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
            await captureWait(SETTLE_MS);
          }
          push(state);
          await captureWait(SETTLE_MS);
          const image = await win.webContents.capturePage();
          writeFileSync(join(dir, `${name}.png`), compositeOverWallpaper(image, CAPTURE_WALLPAPERS[theme]));
          writeFileSync(
            join(dir, `${name}.json`),
            JSON.stringify({ bounds: placement.bounds, anchor: placement.anchor, workArea: area, switching }, null, 2),
          );
        } finally {
          win.destroy();
        }
        await captureWait(300);
      }
    }
    nativeTheme.themeSource = 'system';
    writeFileSync(join(dir, 'latency.json'), JSON.stringify(latency, null, 2));
    const ready = latency.map((l) => l.readyMs);
    const load = latency.map((l) => l.loadMs);
    console.log(
      `[dev] menu captured to ${dir}; open → ready-to-show ${String(Math.min(...ready))}–${String(Math.max(...ready))} ms, → did-finish-load ${String(Math.min(...load))}–${String(Math.max(...load))} ms`,
    );
  };
  setTimeout(() => {
    run().catch((error: unknown) => {
      nativeTheme.themeSource = 'system';
      console.error(`[dev] menu capture failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    });
  }, DELAY_MS);
}
