// Win32 `DesktopBinding` over koffi FFI (ADR 014). One native call per probe; no titles, no process access (class
// names only, to drop shell windows). Security carry-overs (plan § M1-02 result, M1-20 review):
// - m1: `kernel32.dll` loads by bare name — a KnownDLL, already mapped into every process, so `LoadLibraryW` returns
//   that module and never searches a directory; user32 / dwmapi then load by absolute path from the system directory
//   `GetSystemDirectoryW` reports (nothing taken from the environment; the per-user install dir is writable);
// - m3: the WinEvent callback stays registered until exit: an unhook can leave queued out-of-context events that are
//   still dispatched to it, so it is registered once, routes by hook handle and drops events of a removed hook;
// - koffi sync blocks reduced before the first load (spike S4: the defaults cost ≈ +3 MB private).
// koffi is required lazily inside `createWin32Binding`, so a missing or refused native module degrades sensing (the
// sensor catches the throw) instead of failing the main bundle's import.
import { createRequire } from 'node:module';
import { win32 } from 'node:path';
import type Koffi from 'koffi';
import type { DesktopBinding, Hwnd, PxRect, WinEvent, WinEventHook, WinEventRange } from './desktop.ts';

/**
 * koffi preallocates a stack and a heap block for synchronous calls (doc/misc.md), counted in private bytes. These
 * calls pass a few ints and one 16-byte struct; spike S4 measured ≈ +0.33 MB in-process with these sizes.
 */
const KOFFI_SYNC_STACK = 256 * 1024;
const KOFFI_SYNC_HEAP = 64 * 1024;

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GA_ROOT = 2;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const S_OK = 0;
const UINT32_BYTES = 4;
const UTF16_BYTES = 2;
/** Longest class name we compare against (`Shell_SecondaryTrayWnd`, 22) with room; longer names never match. */
const CLASS_BUF_CHARS = 64;
/** `MAX_PATH`: the system directory always fits (a longer answer is refused, never truncated). */
const SYSTEM_DIR_CHARS = 260;
const WINEVENT_OUTOFCONTEXT = 0x0000;
const WINEVENT_SKIPOWNPROCESS = 0x0002;

/** `X:\dir[\dir…]`: a drive letter, a separator, then a non-separator (no UNC, `\\?\`, `\\.\`, drive-relative or bare root). */
const DRIVE_PATH = /^[A-Za-z]:\\[^\\]/;

/**
 * `<systemDir>\<dll>` for the directory `GetSystemDirectoryW` returned. Refuses (TypeError) anything but a plain
 * absolute drive path in normal form — no dot segments, doubled or trailing separators, or forward slashes — so a
 * strange answer degrades sensing instead of loading a DLL from somewhere unexpected.
 */
export function systemDllPath(systemDir: string, dll: string): string {
  if (!DRIVE_PATH.test(systemDir) || win32.normalize(systemDir) !== systemDir || systemDir.endsWith('\\')) {
    throw new TypeError('system directory is not a plain absolute drive path');
  }
  return win32.join(systemDir, dll);
}

let created: DesktopBinding | undefined;

/** The process-wide binding (koffi config and callbacks are process-wide too); throws when koffi cannot load. */
export function createWin32Binding(): DesktopBinding {
  created ??= load();
  return created;
}

function load(): DesktopBinding {
  // koffi's CommonJS entry (stays in app.asar; only `koffi.node` is unpacked). A created `require` returns `any`;
  // this one cast at the module boundary gives it koffi's own published type (its CJS export carries `default`).
  const koffi = (createRequire(import.meta.url)('koffi') as { default: typeof Koffi }).default;
  koffi.config({ ...koffi.config(), sync_stack_size: KOFFI_SYNC_STACK, sync_heap_size: KOFFI_SYNC_HEAP });
  const kernel32 = koffi.load('kernel32.dll');
  const GetSystemDirectoryW = kernel32.func(
    'uint32 __stdcall GetSystemDirectoryW(_Out_ uint8_t *buf, uint32 size)',
  ) as (buf: Buffer, size: number) => number;
  const dirBuf = Buffer.alloc(SYSTEM_DIR_CHARS * UTF16_BYTES);
  const dirChars = GetSystemDirectoryW(dirBuf, SYSTEM_DIR_CHARS);
  if (dirChars <= 0 || dirChars >= SYSTEM_DIR_CHARS) throw new RangeError('GetSystemDirectoryW failed');
  const systemDir = dirBuf.toString('utf16le', 0, dirChars * UTF16_BYTES);
  const user32 = koffi.load(systemDllPath(systemDir, 'user32.dll'));
  const dwmapi = koffi.load(systemDllPath(systemDir, 'dwmapi.dll'));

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
  ) as (min: number, max: number, hmod: number, cb: bigint, pid: number, tid: number, flags: number) => HookHandle;
  const UnhookWinEvent = user32.func('bool __stdcall UnhookWinEvent(intptr hook)') as (hook: HookHandle) => boolean;

  const rectSize = koffi.sizeof(RECT);
  const classBuf = Buffer.alloc(CLASS_BUF_CHARS * UTF16_BYTES);
  let handles: Hwnd[] = [];
  // Registered once and reused by every EnumWindows call (no per-call trampoline); lives until exit. Never throws
  // into native code: on an error it carries on (true), and the list is as complete as it got.
  const enumCb = koffi.register((hwnd: Hwnd) => {
    try {
      handles.push(hwnd);
    } catch {
      // Nothing to do; keep enumerating.
    }
    return true;
  }, koffi.pointer(EnumProc));
  // The one WinEvent callback (m3): routes each event to its hook's listener; a removed hook has none, so its queued
  // events are dropped. Never unregistered, never throws into native code.
  const listeners = new Map<HookHandle, (event: WinEvent) => void>();
  let eventCb: bigint | undefined;

  return {
    topLevel() {
      handles = [];
      EnumWindows(enumCb, 0);
      return handles;
    },
    isVisible: (hwnd) => IsWindowVisible(hwnd),
    isMinimized: (hwnd) => IsIconic(hwnd),
    style: (hwnd) => GetWindowLongPtrW(hwnd, GWL_STYLE),
    exStyle: (hwnd) => GetWindowLongPtrW(hwnd, GWL_EXSTYLE),
    isCloaked(hwnd) {
      const out: [number] = [0];
      return DwmGetUint(hwnd, DWMWA_CLOAKED, out, UINT32_BYTES) === S_OK && out[0] !== 0;
    },
    className(hwnd) {
      const length = GetClassNameW(hwnd, classBuf, CLASS_BUF_CHARS);
      return length > 0 ? classBuf.toString('utf16le', 0, length * UTF16_BYTES) : '';
    },
    bounds(hwnd) {
      const out: PxRectOut = { left: 0, top: 0, right: 0, bottom: 0 };
      return DwmGetRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out, rectSize) === S_OK ? out : null;
    },
    isTopLevel: (hwnd) => hwnd !== 0 && GetAncestor(hwnd, GA_ROOT) === hwnd,
    hook(ranges: readonly WinEventRange[], onEvent): WinEventHook | null {
      eventCb ??= koffi.register((hook: HookHandle, event: number, hwnd: Hwnd, idObject: number, idChild: number) => {
        try {
          listeners.get(hook)?.({ event, hwnd, idObject, idChild });
        } catch {
          // The sensor never throws here; a fault in it must not unwind into user32.
        }
      }, koffi.pointer(WinEventProc));
      const cb = eventCb;
      const hooks = ranges
        .map(([min, max]) => SetWinEventHook(min, max, 0, cb, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS))
        .filter((hook) => hook !== 0);
      if (hooks.length === 0) return null;
      for (const hook of hooks) listeners.set(hook, onEvent);
      return {
        failed: ranges.length - hooks.length,
        unhook: () => {
          for (const hook of hooks) {
            // Queued events for this hook still reach the callback; with no listener they are dropped.
            listeners.delete(hook);
            UnhookWinEvent(hook);
          }
        },
      };
    },
  };
}

/** An `HWINEVENTHOOK` as koffi hands an `intptr` back (the same conversion for the return and the callback arg). */
type HookHandle = number;

/** koffi fills an `_Out_ RECT *` into a plain object. */
type PxRectOut = { -readonly [K in keyof PxRect]: PxRect[K] };
