// Win32 `DesktopBinding` over koffi FFI (ADR 014). One native call per probe; no titles, no process access (class
// names only, to drop shell windows). Security carry-overs from the M1-02 review (plan § M1-02 result):
// - m1: user32 / dwmapi load by absolute System32 path, never by bare name (the per-user install dir is writable);
// - m3: the WinEvent callback stays registered until exit: an unhook can leave queued out-of-context events that are
//   still dispatched to it, so it is registered once and reused by every hook;
// - koffi sync blocks reduced before the first load (spike S4: the defaults cost ≈ +3 MB private).
// koffi is required lazily inside `createWin32Binding`, so a missing or refused native module degrades sensing (the
// sensor catches the throw) instead of failing the main bundle's import.
import { createRequire } from 'node:module';
import { win32 } from 'node:path';
import type Koffi from 'koffi';
import { WIN_EVENT_RANGES, type DesktopBinding, type Hwnd, type PxRect, type WinEvent } from './desktop.ts';

/**
 * koffi preallocates a stack and a heap block for synchronous calls (doc/misc.md), counted in private bytes. These
 * calls pass a few ints and one 16-byte struct; spike S4 measured ≈ +0.33 MB in-process with these sizes.
 */
const KOFFI_SYNC_STACK = 256 * 1024;
const KOFFI_SYNC_HEAP = 64 * 1024;

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CHILD = 0x40000000;
const WS_EX_TOOLWINDOW = 0x00000080;
const GW_OWNER = 4;
const GA_ROOT = 2;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const S_OK = 0;
const UINT32_BYTES = 4;
/** Longest class name we compare against (`Shell_SecondaryTrayWnd`, 22) with room; longer names never match. */
const CLASS_BUF_CHARS = 64;
const WINEVENT_OUTOFCONTEXT = 0x0000;
const WINEVENT_SKIPOWNPROCESS = 0x0002;

/** `%SystemRoot%\System32\<dll>`; `C:\Windows` when the variable is missing or not an absolute path. */
export function system32Path(dll: string, systemRoot: string | undefined): string {
  const root = systemRoot !== undefined && win32.isAbsolute(systemRoot) ? systemRoot : 'C:\\Windows';
  return win32.join(root, 'System32', dll);
}

let created: DesktopBinding | undefined;

/** The process-wide binding (koffi config and callbacks are process-wide too); throws when koffi cannot load. */
export function createWin32Binding(): DesktopBinding {
  created ??= load();
  return created;
}

function load(): DesktopBinding {
  // CommonJS entry of an external dependency (stays in app.asar; only `koffi.node` is unpacked).
  const koffi = (createRequire(import.meta.url)('koffi') as { default: typeof Koffi }).default;
  koffi.config({ ...koffi.config(), sync_stack_size: KOFFI_SYNC_STACK, sync_heap_size: KOFFI_SYNC_HEAP });
  const systemRoot = process.env['SystemRoot'];
  const user32 = koffi.load(system32Path('user32.dll', systemRoot));
  const dwmapi = koffi.load(system32Path('dwmapi.dll', systemRoot));

  const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
  const EnumProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr hwnd, intptr lParam)');
  const WinEventProc = koffi.proto(
    'void __stdcall WinEventProc(intptr hook, uint32 event, intptr hwnd, long idObject, long idChild, uint32 thread, uint32 time)',
  );
  // koffi types every function as `(...args: any[]) => any`; each is narrowed here to its C prototype.
  const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr lParam)') as (
    cb: bigint,
    lParam: number,
  ) => boolean;
  const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr hwnd)') as (hwnd: Hwnd) => boolean;
  const IsIconic = user32.func('bool __stdcall IsIconic(intptr hwnd)') as (hwnd: Hwnd) => boolean;
  const GetWindowLongPtrW = user32.func('intptr __stdcall GetWindowLongPtrW(intptr hwnd, int index)') as (
    hwnd: Hwnd,
    index: number,
  ) => number;
  const GetWindow = user32.func('intptr __stdcall GetWindow(intptr hwnd, uint32 cmd)') as (
    hwnd: Hwnd,
    cmd: number,
  ) => number;
  const GetAncestor = user32.func('intptr __stdcall GetAncestor(intptr hwnd, uint32 flags)') as (
    hwnd: Hwnd,
    flags: number,
  ) => number;
  const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr hwnd, _Out_ uint8_t *buf, int max)') as (
    hwnd: Hwnd,
    buf: Buffer,
    max: number,
  ) => number;
  const DwmGetRect = dwmapi.func(
    'int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attr, _Out_ RECT *value, uint32 size)',
  ) as (hwnd: Hwnd, attr: number, out: PxRectOut, size: number) => number;
  const DwmGetUint = dwmapi.func(
    'int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attr, _Out_ uint32 *value, uint32 size)',
  ) as (hwnd: Hwnd, attr: number, out: [number], size: number) => number;
  const SetWinEventHook = user32.func(
    'intptr __stdcall SetWinEventHook(uint32 min, uint32 max, intptr hmod, WinEventProc *cb, uint32 pid, uint32 tid, uint32 flags)',
  ) as (min: number, max: number, hmod: number, cb: bigint, pid: number, tid: number, flags: number) => number;
  const UnhookWinEvent = user32.func('bool __stdcall UnhookWinEvent(intptr hook)') as (hook: number) => boolean;

  const rectSize = koffi.sizeof(RECT);
  const classBuf = Buffer.alloc(CLASS_BUF_CHARS * 2);
  let handles: Hwnd[] = [];
  // Registered once and reused by every EnumWindows call (no per-call trampoline); lives until exit.
  const enumCb = koffi.register((hwnd: Hwnd) => {
    handles.push(hwnd);
    return true;
  }, koffi.pointer(EnumProc));
  // The one WinEvent callback (m3): forwards to the current listener; never unregistered.
  let listener: ((event: WinEvent) => void) | undefined;
  let eventCb: bigint | undefined;

  return {
    topLevel() {
      handles = [];
      EnumWindows(enumCb, 0);
      return handles;
    },
    isVisible: (hwnd) => IsWindowVisible(hwnd),
    isMinimized: (hwnd) => IsIconic(hwnd),
    isChildOrTool: (hwnd) =>
      (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_CHILD) !== 0 ||
      (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) !== 0,
    isOwned: (hwnd) => GetWindow(hwnd, GW_OWNER) !== 0,
    isCloaked(hwnd) {
      const out: [number] = [0];
      return DwmGetUint(hwnd, DWMWA_CLOAKED, out, UINT32_BYTES) === S_OK && out[0] !== 0;
    },
    className(hwnd) {
      const length = GetClassNameW(hwnd, classBuf, CLASS_BUF_CHARS);
      return length > 0 ? classBuf.toString('utf16le', 0, length * 2) : '';
    },
    bounds(hwnd) {
      const out: PxRectOut = { left: 0, top: 0, right: 0, bottom: 0 };
      return DwmGetRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out, rectSize) === S_OK ? out : null;
    },
    isTopLevel: (hwnd) => hwnd !== 0 && GetAncestor(hwnd, GA_ROOT) === hwnd,
    hook(onEvent) {
      eventCb ??= koffi.register((_hook: number, event: number, hwnd: Hwnd, idObject: number, idChild: number) => {
        listener?.({ event, hwnd, idObject, idChild });
      }, koffi.pointer(WinEventProc));
      const cb = eventCb;
      const hooks = WIN_EVENT_RANGES.map(([min, max]) =>
        SetWinEventHook(min, max, 0, cb, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS),
      ).filter((hook) => hook !== 0);
      if (hooks.length === 0) return null;
      listener = onEvent;
      return () => {
        // Queued events still reach the registered callback; with no listener they are dropped.
        listener = undefined;
        for (const hook of hooks) UnhookWinEvent(hook);
      };
    },
  };
}

/** koffi fills an `_Out_ RECT *` into a plain object. */
type PxRectOut = { -readonly [K in keyof PxRect]: PxRect[K] };
