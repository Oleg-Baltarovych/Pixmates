// Desktop window sensor (SPEC §4.2, ADR 014, plan M1-20): the visible top-level windows of the stage display, front
// to back, in overlay DIP, with opaque ids. The native calls sit behind `DesktopBinding` (`desktop.win32.ts` over
// koffi; a fake in tests); this module owns the filtering, the px → DIP conversion and the cadence `SetSensing` asks
// for. No titles and no process access: the binding offers neither. HWNDs never leave this module.
import { CLIP_MARGIN_DIP, DESKTOP_SENSING, PX_COORD_MAX } from '../../content/desktop.ts';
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

/** An inclusive WinEvent range `[min, max]` for one `SetWinEventHook` call. */
export type WinEventRange = readonly [number, number];

/** What `DesktopBinding.hook` installed: `failed` ranges could not be hooked; `unhook` removes the rest. */
export interface WinEventHook {
  readonly failed: number;
  unhook(): void;
}

/**
 * The native calls the sensor needs, one Win32 call each, so the filter order (cheap probes first, early exit) and
 * the style rules stay here and are testable with a fake. Every probe takes a handle that may already be gone and then
 * answers falsy / 0; a probe may also throw (the sensor skips that window).
 */
export interface DesktopBinding {
  /** Top-level handles, front to back (`EnumWindows`). */
  topLevel(): readonly Hwnd[];
  /** `IsWindowVisible`. */
  isVisible(hwnd: Hwnd): boolean;
  /** `IsIconic`. */
  isMinimized(hwnd: Hwnd): boolean;
  /** `GetWindowLongPtrW(GWL_STYLE)` (bits in `WS`). */
  style(hwnd: Hwnd): number;
  /** `GetWindowLongPtrW(GWL_EXSTYLE)` (bits in `WS_EX`). */
  exStyle(hwnd: Hwnd): number;
  /** `DWMWA_CLOAKED` ≠ 0 (another virtual desktop, a suspended UWP app). */
  isCloaked(hwnd: Hwnd): boolean;
  /** `GetClassNameW` (only to drop shell windows; never logged). */
  className(hwnd: Hwnd): string;
  /** `DWMWA_EXTENDED_FRAME_BOUNDS` (visible bounds, no invisible resize border), physical px; null on failure. */
  bounds(hwnd: Hwnd): PxRect | null;
  /** `GetAncestor(hwnd, GA_ROOT) === hwnd` and not 0. */
  isTopLevel(hwnd: Hwnd): boolean;
  /**
   * Installs an out-of-context WinEvent hook per range (own process skipped); events arrive on the main thread's
   * message loop. Null when no range could be hooked. The binding keeps its one callback registered until exit (an
   * unhook can still leave queued events for it, which it then drops), so hooking again reuses it.
   */
  hook(ranges: readonly WinEventRange[], onEvent: (event: WinEvent) => void): WinEventHook | null;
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

/**
 * Ranges hooked whenever sensing is on, each as narrow as possible (a wide range would also deliver menu, scroll and
 * caret events). Location changes are not among them: see `LOCATION_RANGE`.
 */
const BASE_RANGES: readonly WinEventRange[] = [
  [WIN_EVENT.foreground, WIN_EVENT.foreground],
  [WIN_EVENT.moveSizeStart, WIN_EVENT.moveSizeEnd],
  [WIN_EVENT.minimizeStart, WIN_EVENT.minimizeEnd],
  [WIN_EVENT.destroy, WIN_EVENT.hide],
  [WIN_EVENT.cloaked, WIN_EVENT.uncloaked],
];

/**
 * `EVENT_OBJECT_LOCATIONCHANGE`, hooked only while `fast` (ADR 014): it is the busiest event (every cursor move,
 * caret blink and animated window, each a native → JS callback), and on the floor (`slow`) user moves and resizes
 * arrive as move/size start–end anyway; programmatic moves and snaps wait for the slow refresh, and slow → fast
 * re-lists within the fast coalesce.
 */
const LOCATION_RANGE: readonly WinEventRange[] = [[WIN_EVENT.locationChange, WIN_EVENT.locationChange]];

/** Every range the sensor may hook (base + location). */
export const WIN_EVENT_RANGES: readonly WinEventRange[] = [...BASE_RANGES, ...LOCATION_RANGE];

/** Window style bits (WinUser.h) the filter reads. */
export const WS = { child: 0x40000000 } as const;

/** Extended window style bits (WinUser.h) the filter reads or the tests name. */
export const WS_EX = {
  dlgModalFrame: 0x00000001,
  topmost: 0x00000008,
  transparent: 0x00000020,
  toolWindow: 0x00000080,
  appWindow: 0x00040000,
  layered: 0x00080000,
  noActivate: 0x08000000,
} as const;

const CLICK_THROUGH = WS_EX.layered | WS_EX.transparent;

/**
 * ADR 014 style rule: a child, a tool window not forced onto the taskbar (`WS_EX_APPWINDOW` wins), or a click-through
 * overlay (`WS_EX_LAYERED | WS_EX_TRANSPARENT`: input passes through it, it is usually invisible or a HUD) is never a
 * surface or an occluder. Owned windows (dialogs) and no-activate topmost windows (on-screen keyboard, picture in
 * picture) are kept: they visibly cover what is under them.
 */
function excludedByStyle(style: number, exStyle: number): boolean {
  if ((style & WS.child) !== 0) return true;
  if ((exStyle & WS_EX.toolWindow) !== 0 && (exStyle & WS_EX.appWindow) === 0) return true;
  return (exStyle & CLICK_THROUGH) === CLICK_THROUGH;
}

/** Desktop and taskbar windows: always visible, never a surface (their tops are the screen or the taskbar). */
export const SHELL_CLASSES: ReadonlySet<string> = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
]);

const HWND_BYTES = 8;

/**
 * Our window handle from `BrowserWindow.getNativeWindowHandle()` (an HWND in 8 little-endian bytes on x64), or
 * undefined for a buffer of another size or a value no HWND can have (outside the safe integers).
 */
export function hwndOf(handle: Buffer): Hwnd | undefined {
  if (handle.length !== HWND_BYTES) return undefined;
  const value = Number(handle.readBigInt64LE());
  return Number.isSafeInteger(value) ? value : undefined;
}

export interface DesktopSensorDeps {
  /** Creates the native binding on first use; a throw (koffi missing, DLL refused) degrades sensing to no windows. */
  readonly binding: () => DesktopBinding;
  /**
   * Physical px → screen DIP (`screen.screenToDipRect(null, rect)`, per the display the rect is on). The sensor applies
   * no scale of its own; a rect straddling two displays of different scale gets the one display Electron picks.
   */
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

type OnRate = Exclude<SensingRate, 'off'>;

/** A listed window: its id and rect in the snapshot (to keep the id across off → on only if the rect held). */
type Listed = DesktopWindow;

export class DesktopSensor {
  readonly #deps: DesktopSensorDeps;
  readonly #warn: (message: string) => void;
  /** Failure kinds already warned about (once per sensor). */
  readonly #warned = new Set<string>();
  #rate: SensingRate = 'off';
  #disposed = false;
  /** undefined = not created yet; null = creation failed (sensing degraded to no windows for this run). */
  #binding: DesktopBinding | null | undefined;
  #baseHook: WinEventHook | null = null;
  #locationHook: WinEventHook | null = null;
  #listTimer: NodeJS.Timeout | undefined;
  /** When the pending list fires (`Date.now()` ms); meaningful only while `#listTimer` is set. */
  #listDue = 0;
  #refreshTimer: NodeJS.Timeout | undefined;
  /** The next list sends even an unchanged snapshot (a waking core waits for one, `WAKE_WORLD_WAIT_MS`). */
  #force = false;
  #failing = false;
  #windows: readonly DesktopWindow[] = [];
  /** Handles in the last snapshot (events about them always matter). */
  #listed: ReadonlyMap<Hwnd, Listed> = new Map();
  /** HWND → opaque id, for the top-level handles of the last enumeration (a gone handle loses its id). */
  readonly #ids = new Map<Hwnd, WindowId>();
  /**
   * The listed windows as sensing went off. No destroy events arrive while off, so a handle may be another window by
   * the wake: the wake's first list keeps an id only for a handle whose rect is unchanged, then this is emptied.
   */
  #parked: ReadonlyMap<Hwnd, Listed> = new Map();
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
   * timer turn (never re-entrantly inside the caller's effect loop), sent even if unchanged. `slow` → `fast` hooks
   * location changes and re-lists within the fast coalesce (slow did not watch them); `fast` → `slow` unhooks them.
   * Both re-arm the refresh at the new period.
   */
  setRate(rate: SensingRate): void {
    if (this.#disposed || rate === this.#rate) return;
    const waking = this.#rate === 'off';
    this.#rate = rate;
    if (rate === 'off') {
      this.#stop();
      return;
    }
    if (waking) {
      this.#hookBase();
      this.#force = true;
      this.#scheduleList(0);
    }
    if (rate === 'fast') {
      this.#hookLocation();
      if (!waking && this.#binding != null) this.#scheduleList(DESKTOP_SENSING.fast.coalesceMs);
    } else {
      this.#unhookLocation();
    }
    if (!waking) this.#armRefresh(rate);
  }

  /** The last snapshot sent (empty before the first). */
  get windows(): readonly DesktopWindow[] {
    return this.#windows;
  }

  /** Display metrics or the stage display changed: re-list in the next timer turn (when sensing is on). */
  refresh(): void {
    if (this.#rate === 'off') return;
    this.#scheduleList(0);
  }

  /** Quit: unhook, clear every timer. Idempotent; the sensor stays off afterwards, even if an unhook throws. */
  dispose(): void {
    this.#disposed = true;
    this.#rate = 'off';
    this.#stop();
  }

  #stop(): void {
    clearTimeout(this.#listTimer);
    clearTimeout(this.#refreshTimer);
    this.#listTimer = undefined;
    this.#refreshTimer = undefined;
    this.#force = false;
    this.#unhookLocation();
    this.#baseHook = unhook(this.#baseHook);
    // Before the wake's first list `#listed` is empty and `#parked` still holds the earlier windows: keep those.
    if (this.#listed.size > 0) this.#parked = this.#listed;
    this.#listed = new Map();
    this.#ids.clear();
  }

  #warnOnce(kind: string, message: string): void {
    if (this.#warned.has(kind)) return;
    this.#warned.add(kind);
    this.#warn(message);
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

  #install(ranges: readonly WinEventRange[]): WinEventHook | null {
    const binding = this.#ensureBinding();
    if (binding === null) return null;
    let hook: WinEventHook | null;
    try {
      hook = binding.hook(ranges, (event) => {
        this.#onEvent(event);
      });
    } catch {
      hook = null;
    }
    if (hook === null) this.#warnOnce('hook', '[desktop] WinEvent hook unavailable; refreshing on the timer only');
    else if (hook.failed > 0) this.#warnOnce('hook', '[desktop] some WinEvent hook ranges unavailable');
    return hook;
  }

  #hookBase(): void {
    this.#baseHook ??= this.#install(BASE_RANGES);
  }

  #hookLocation(): void {
    this.#locationHook ??= this.#install(LOCATION_RANGE);
  }

  #unhookLocation(): void {
    this.#locationHook = unhook(this.#locationHook);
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

  /**
   * One list `delayMs` from now, or sooner if one is already due earlier: events coalesce onto a pending list, and a
   * shorter delay (refresh, slow → fast) pulls a later one in.
   */
  #scheduleList(delayMs: number): void {
    const due = Date.now() + delayMs;
    if (this.#listTimer !== undefined) {
      if (this.#listDue <= due) return;
      clearTimeout(this.#listTimer);
    }
    this.#listDue = due;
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
        // A waking core waits for a snapshot: give it an empty world once rather than none.
        if (this.#force) this.#send([]);
        return;
      }
    }
    this.#armRefresh(rate);
    if (!this.#force && sameWindows(next, this.#windows)) return;
    this.#send(next);
  }

  /** Hands a snapshot over; commits it (and clears the force) only when the consumer took it without throwing. */
  #send(next: readonly DesktopWindow[]): void {
    try {
      this.#deps.onWindows(next);
    } catch (error) {
      this.#warnOnce('consumer', `[desktop] snapshot consumer failed: ${errorName(error)}`);
      return;
    }
    this.#windows = next;
    this.#force = false;
  }

  /** ADR 014 filters (cheap probes first), physical px → overlay DIP with integer edges, clipped, ≤ the core's cap. */
  #enumerate(binding: DesktopBinding): readonly DesktopWindow[] {
    const handles = binding.topLevel();
    const own = new Set(this.#deps.ownHandles());
    const area = this.#deps.workArea();
    const kept: DesktopWindow[] = [];
    const listed = new Map<Hwnd, Listed>();
    for (const hwnd of handles) {
      if (kept.length >= INPUT_LIMITS.windows) break;
      if (own.has(hwnd)) continue;
      let rect: Rect | null;
      try {
        rect = this.#probe(binding, hwnd, area);
      } catch (error) {
        this.#warnOnce('probe', `[desktop] a window probe failed; window skipped: ${errorName(error)}`);
        continue;
      }
      if (rect === null) continue;
      const window = { id: this.#idOf(hwnd, rect), rect };
      kept.push(window);
      listed.set(hwnd, window);
    }
    const alive = new Set(handles);
    for (const hwnd of this.#ids.keys()) if (!alive.has(hwnd)) this.#ids.delete(hwnd);
    this.#listed = listed;
    this.#parked = new Map();
    return kept;
  }

  /** The window's overlay rect, or null when a filter drops it. May throw (binding or `toDip` fault). */
  #probe(binding: DesktopBinding, hwnd: Hwnd, area: Rect): Rect | null {
    if (!binding.isVisible(hwnd) || binding.isMinimized(hwnd)) return null;
    if (excludedByStyle(binding.style(hwnd), binding.exStyle(hwnd))) return null;
    if (binding.isCloaked(hwnd) || SHELL_CLASSES.has(binding.className(hwnd))) return null;
    const px = binding.bounds(hwnd);
    return px === null ? null : this.#toOverlay(px, area);
  }

  /**
   * Physical px → screen DIP (`toDip`) → overlay DIP, edges rounded to whole DIP here at the boundary (plan M1-20: the
   * core never sees sub-DIP jitter; adjacent windows stay adjacent), clipped to the work area ± `CLIP_MARGIN_DIP`.
   * Null when outside ±`PX_COORD_MAX` px, non-finite, empty, or wholly outside the work area.
   */
  #toOverlay(px: PxRect, area: Rect): Rect | null {
    if (![px.left, px.top, px.right, px.bottom].every((v) => Math.abs(v) <= PX_COORD_MAX)) return null;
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

  #idOf(hwnd: Hwnd, rect: Rect): WindowId {
    let id = this.#ids.get(hwnd);
    if (id === undefined) {
      const parked = this.#parked.get(hwnd);
      id = parked !== undefined && sameRect(parked.rect, rect) ? parked.id : `w${String(this.#nextId++)}`;
      this.#ids.set(hwnd, id);
    }
    return id;
  }
}

/** Unhooks (a throw is swallowed: quit and off must finish) and returns null for the caller to store. */
function unhook(hook: WinEventHook | null): null {
  try {
    hook?.unhook();
  } catch {
    // The hook is gone either way for us; the binding drops whatever is still queued for it.
  }
  return null;
}

/** An error's kind for a log line (never its message: it could carry system text). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const sameRect = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function sameWindows(a: readonly DesktopWindow[], b: readonly DesktopWindow[]): boolean {
  return (
    a.length === b.length &&
    a.every((w, i) => {
      const o = b[i];
      return o !== undefined && w.id === o.id && sameRect(w.rect, o.rect);
    })
  );
}
