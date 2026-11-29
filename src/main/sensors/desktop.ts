// Desktop window sensor (SPEC §4.2, ADR 014, plan M1-20): the visible top-level windows of the stage display, front
// to back, in overlay DIP, with opaque ids. The native calls sit behind `DesktopBinding` (`desktop.win32.ts` over
// koffi; a fake in tests); this module owns the filtering, the px → DIP conversion and the cadence `SetSensing` asks
// for. No titles and no process access: the binding offers neither. HWNDs never leave this module.
import { DESKTOP_SENSING } from '../../content/desktop.ts';
import { INPUT_LIMITS } from '../../content/behavior.ts';
import type { DesktopWindow, Rect, SensingRate, WindowId } from '../../core/types.ts';

/** A native window handle (HWND as a number; main only). */
export type Hwnd = number;

/** Physical-pixel rectangle as Win32 gives it (exclusive right / bottom). */
export interface PxRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A WinEvent as the hook delivers it (`WinEventProc` arguments the sensor reads). */
export interface WinEvent {
  readonly event: number;
  readonly hwnd: Hwnd;
  readonly idObject: number;
  readonly idChild: number;
}

/**
 * The native calls the sensor needs, one Win32 call each, so the filter order (cheap probes first, early exit) stays
 * here and is testable with a fake. Every probe takes a handle that may already be gone and then answers falsy.
 */
export interface DesktopBinding {
  /** Top-level handles, front to back (`EnumWindows`). */
  topLevel(): readonly Hwnd[];
  /** `IsWindowVisible`. */
  isVisible(hwnd: Hwnd): boolean;
  /** `IsIconic`. */
  isMinimized(hwnd: Hwnd): boolean;
  /** `WS_CHILD` style or `WS_EX_TOOLWINDOW` extended style. */
  isChildOrTool(hwnd: Hwnd): boolean;
  /** Has an owner window (dialogs, popups). */
  isOwned(hwnd: Hwnd): boolean;
  /** `DWMWA_CLOAKED` ≠ 0 (another virtual desktop, a suspended UWP app). */
  isCloaked(hwnd: Hwnd): boolean;
  /** `GetClassNameW` (only to drop shell windows; never logged). */
  className(hwnd: Hwnd): string;
  /** `DWMWA_EXTENDED_FRAME_BOUNDS` (visible bounds, no invisible resize border), physical px; null on failure. */
  bounds(hwnd: Hwnd): PxRect | null;
  /** `GetAncestor(hwnd, GA_ROOT) === hwnd` and not 0. */
  isTopLevel(hwnd: Hwnd): boolean;
  /**
   * Installs the out-of-context WinEvent hook (`WIN_EVENT.ranges`, own process skipped); events arrive on the main
   * thread's message loop. Returns the unhook, or null when no range could be hooked. The binding keeps its callback
   * registered until exit (an unhook can still leave queued events for it), so hooking again reuses it.
   */
  hook(onEvent: (event: WinEvent) => void): (() => void) | null;
}

/** WinEvent numbers (WinUser.h) the hook asks for and the sensor reads. */
export const WIN_EVENT = {
  foreground: 0x0003,
  moveSizeStart: 0x000a,
  moveSizeEnd: 0x000b,
  minimizeStart: 0x0016,
  minimizeEnd: 0x0017,
  destroy: 0x8001,
  show: 0x8002,
  hide: 0x8003,
  locationChange: 0x800b,
  cloaked: 0x8017,
  uncloaked: 0x8018,
  /** `OBJID_WINDOW` / `CHILDID_SELF`: the window itself, not its caret, cursor, scrollbars or child objects. */
  objWindow: 0,
  childSelf: 0,
} as const;

/** Hook ranges `[min, max]`, each as narrow as possible: a wide range would also deliver menu, scroll and caret events. */
export const WIN_EVENT_RANGES: readonly (readonly [number, number])[] = [
  [WIN_EVENT.foreground, WIN_EVENT.foreground],
  [WIN_EVENT.moveSizeStart, WIN_EVENT.moveSizeEnd],
  [WIN_EVENT.minimizeStart, WIN_EVENT.minimizeEnd],
  [WIN_EVENT.destroy, WIN_EVENT.hide],
  [WIN_EVENT.locationChange, WIN_EVENT.locationChange],
  [WIN_EVENT.cloaked, WIN_EVENT.uncloaked],
];

/** Desktop and taskbar windows: always visible, never a surface (their tops are the screen or the taskbar). */
export const SHELL_CLASSES: ReadonlySet<string> = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
]);

/** Our window handle from `BrowserWindow.getNativeWindowHandle()` (an HWND in 8 little-endian bytes on x64). */
export function hwndOf(handle: Buffer): Hwnd {
  return Number(handle.readBigUInt64LE());
}

export interface DesktopSensorDeps {
  /** Creates the native binding on first use; a throw (koffi missing, DLL refused) degrades sensing to no windows. */
  readonly binding: () => DesktopBinding;
  /** Physical px → screen DIP (`screen.screenToDipRect(null, rect)`, per the display the rect is on). */
  readonly toDip: (rect: Rect) => Rect;
  /** The stage display's work area, screen DIP (the overlay; its top-left is the overlay origin). */
  readonly workArea: () => Rect;
  /** Handles of every Pixmates window (dropped). */
  readonly ownHandles: () => readonly Hwnd[];
  /** A new snapshot: overlay DIP, front to back, ≤ `INPUT_LIMITS.windows`. Called from a timer, never re-entrantly. */
  readonly onWindows: (windows: readonly DesktopWindow[]) => void;
  /** One line per failure kind, no window data. Default `console.warn`. */
  readonly warn?: (message: string) => void;
}

/**
 * How far past the work area a clipped rect may reach, DIP. A window extending beyond the overlay is cut to the work
 * area plus this margin: a top cut to −1 is above the overlay, so it is never a surface (`visibleTops` keeps edges
 * inside the work area only), while the part over the overlay still hides what it covers. Keeps every coordinate
 * inside `INPUT_LIMITS.coordDip`, which the core checks.
 */
const CLIP_MARGIN_DIP = 1;

type OnRate = Exclude<SensingRate, 'off'>;

export class DesktopSensor {
  readonly #deps: DesktopSensorDeps;
  readonly #warn: (message: string) => void;
  #rate: SensingRate = 'off';
  #disposed = false;
  /** undefined = not created yet; null = creation failed (sensing degraded to no windows for this run). */
  #binding: DesktopBinding | null | undefined;
  #unhook: (() => void) | null = null;
  #listTimer: NodeJS.Timeout | undefined;
  #refreshTimer: NodeJS.Timeout | undefined;
  /** The next list sends even an unchanged snapshot (a waking core waits for one, `WAKE_WORLD_WAIT_MS`). */
  #force = false;
  #failing = false;
  #windows: readonly DesktopWindow[] = [];
  /** Handles in the last snapshot (events about them always matter). */
  #listed: ReadonlySet<Hwnd> = new Set();
  /** HWND → opaque id, for the top-level handles of the last enumeration (a gone handle loses its id). */
  readonly #ids = new Map<Hwnd, WindowId>();
  #nextId = 1;

  constructor(deps: DesktopSensorDeps) {
    this.#deps = deps;
    this.#warn =
      deps.warn ??
      ((message) => {
        console.warn(message);
      });
  }

  /**
   * The cadence of `SetSensing.desktop`. `off` → unhook, no timers. Turning on → hook, and a snapshot in the next
   * timer turn (never re-entrantly inside the caller's effect loop), sent even if unchanged. `slow` ↔ `fast` only
   * re-arms the refresh at the new period.
   */
  setRate(rate: SensingRate): void {
    if (this.#disposed || rate === this.#rate) return;
    const waking = this.#rate === 'off';
    this.#rate = rate;
    if (rate === 'off') {
      this.#stop();
    } else if (waking) {
      this.#hook();
      this.#force = true;
      this.#scheduleList(0);
    } else {
      this.#armRefresh(rate);
    }
  }

  /** The last snapshot sent (empty before the first). */
  get windows(): readonly DesktopWindow[] {
    return this.#windows;
  }

  /** Display metrics changed: re-list in the next timer turn (when sensing is on). */
  refresh(): void {
    if (this.#rate === 'off') return;
    clearTimeout(this.#listTimer);
    this.#listTimer = undefined;
    this.#scheduleList(0);
  }

  /** Quit: unhook, clear every timer. Idempotent; the sensor stays off afterwards. */
  dispose(): void {
    this.#rate = 'off';
    this.#stop();
    this.#disposed = true;
  }

  #stop(): void {
    clearTimeout(this.#listTimer);
    clearTimeout(this.#refreshTimer);
    this.#listTimer = undefined;
    this.#refreshTimer = undefined;
    this.#unhook?.();
    this.#unhook = null;
  }

  #ensureBinding(): DesktopBinding | null {
    if (this.#binding === undefined) {
      try {
        this.#binding = this.#deps.binding();
      } catch (error) {
        this.#binding = null;
        this.#warn(`[desktop] window sensing unavailable: ${errorName(error)}`);
      }
    }
    return this.#binding;
  }

  #hook(): void {
    const binding = this.#ensureBinding();
    if (binding === null) return;
    let unhook: (() => void) | null;
    try {
      unhook = binding.hook((event) => {
        this.#onEvent(event);
      });
    } catch {
      unhook = null;
    }
    if (unhook === null) this.#warn('[desktop] WinEvent hook unavailable; refreshing on the timer only');
    this.#unhook = unhook;
  }

  #onEvent({ event, hwnd, idObject, idChild }: WinEvent): void {
    // Runs inside the native callback: never throw into it.
    try {
      const rate = this.#rate;
      const binding = this.#binding;
      if (rate === 'off' || binding == null) return;
      if (idObject !== WIN_EVENT.objWindow || idChild !== WIN_EVENT.childSelf || hwnd === 0) return;
      if (event === WIN_EVENT.destroy) this.#ids.delete(hwnd);
      const relevant = this.#listed.has(hwnd) || (binding.isTopLevel(hwnd) && binding.isVisible(hwnd));
      if (relevant) this.#scheduleList(DESKTOP_SENSING[rate].coalesceMs);
    } catch {
      // A probe on a handle that vanished mid-call: the next refresh catches up.
    }
  }

  /** One list `delayMs` from now, unless one is already pending (events coalesce onto it). */
  #scheduleList(delayMs: number): void {
    if (this.#listTimer !== undefined) return;
    this.#listTimer = setTimeout(() => {
      this.#listTimer = undefined;
      this.#list();
    }, delayMs);
  }

  /** The safety refresh, `refreshMs` after the last list (none for a binding that never loaded). */
  #armRefresh(rate: OnRate): void {
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = undefined;
    if (this.#binding == null) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined;
      this.#list();
    }, DESKTOP_SENSING[rate].refreshMs);
  }

  #list(): void {
    const rate = this.#rate;
    if (rate === 'off') return;
    const binding = this.#ensureBinding();
    let next: readonly DesktopWindow[] = [];
    if (binding !== null) {
      try {
        next = this.#enumerate(binding);
        this.#failing = false;
      } catch (error) {
        if (!this.#failing) this.#warn(`[desktop] window enumeration failed: ${errorName(error)}`);
        this.#failing = true;
        this.#armRefresh(rate);
        return;
      }
    }
    this.#armRefresh(rate);
    const force = this.#force;
    this.#force = false;
    if (!force && sameWindows(next, this.#windows)) return;
    this.#windows = next;
    this.#deps.onWindows(next);
  }

  /** ADR 014 filters (cheap probes first), physical px → overlay DIP with integer edges, clipped, ≤ the core's cap. */
  #enumerate(binding: DesktopBinding): readonly DesktopWindow[] {
    const handles = binding.topLevel();
    const own = new Set(this.#deps.ownHandles());
    const area = this.#deps.workArea();
    const kept: DesktopWindow[] = [];
    const listed = new Set<Hwnd>();
    for (const hwnd of handles) {
      if (kept.length >= INPUT_LIMITS.windows) break;
      if (own.has(hwnd) || !binding.isVisible(hwnd) || binding.isMinimized(hwnd)) continue;
      if (binding.isChildOrTool(hwnd) || binding.isOwned(hwnd) || binding.isCloaked(hwnd)) continue;
      if (SHELL_CLASSES.has(binding.className(hwnd))) continue;
      const px = binding.bounds(hwnd);
      const rect = px === null ? null : this.#toOverlay(px, area);
      if (rect === null) continue;
      kept.push({ id: this.#idOf(hwnd), rect });
      listed.add(hwnd);
    }
    const alive = new Set(handles);
    for (const hwnd of this.#ids.keys()) if (!alive.has(hwnd)) this.#ids.delete(hwnd);
    this.#listed = listed;
    return kept;
  }

  /**
   * Physical px → screen DIP (`toDip`) → overlay DIP, edges rounded to whole DIP here at the boundary (plan M1-20: the
   * core never sees sub-DIP jitter; adjacent windows stay adjacent), clipped to the work area ± `CLIP_MARGIN_DIP`.
   * Null when non-finite, empty, or wholly outside the work area.
   */
  #toOverlay(px: PxRect, area: Rect): Rect | null {
    const dip = this.#deps.toDip({ x: px.left, y: px.top, width: px.right - px.left, height: px.bottom - px.top });
    if (![dip.x, dip.y, dip.width, dip.height].every(Number.isFinite)) return null;
    const left = Math.round(dip.x - area.x);
    const top = Math.round(dip.y - area.y);
    const right = Math.round(dip.x + dip.width - area.x);
    const bottom = Math.round(dip.y + dip.height - area.y);
    if (right - left < INPUT_LIMITS.windowMinDip || bottom - top < INPUT_LIMITS.windowMinDip) return null;
    if (right <= 0 || bottom <= 0 || left >= area.width || top >= area.height) return null;
    const x = Math.max(left, -CLIP_MARGIN_DIP);
    const y = Math.max(top, -CLIP_MARGIN_DIP);
    return {
      x,
      y,
      width: Math.min(right, area.width + CLIP_MARGIN_DIP) - x,
      height: Math.min(bottom, area.height + CLIP_MARGIN_DIP) - y,
    };
  }

  #idOf(hwnd: Hwnd): WindowId {
    let id = this.#ids.get(hwnd);
    if (id === undefined) {
      id = `w${String(this.#nextId++)}`;
      this.#ids.set(hwnd, id);
    }
    return id;
  }
}

/** An error's kind for a log line (never its message: it could carry system text). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function sameWindows(a: readonly DesktopWindow[], b: readonly DesktopWindow[]): boolean {
  return (
    a.length === b.length &&
    a.every((w, i) => {
      const o = b[i];
      return (
        o !== undefined &&
        w.id === o.id &&
        w.rect.x === o.rect.x &&
        w.rect.y === o.rect.y &&
        w.rect.width === o.rect.width &&
        w.rect.height === o.rect.height
      );
    })
  );
}
