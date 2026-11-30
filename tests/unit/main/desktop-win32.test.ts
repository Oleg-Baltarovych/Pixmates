import { describe, expect, it, vi } from 'vitest';
import { checkWorld } from '../../../src/core/validate.ts';
import type { DesktopWindow } from '../../../src/core/types.ts';
import { DesktopSensor, WIN_EVENT_RANGES, type DesktopBinding, type Hwnd } from '../../../src/main/sensors/desktop.ts';
import { createWin32Binding, systemDllPath } from '../../../src/main/sensors/desktop.win32.ts';

describe('systemDllPath (security m-1: DLLs only from the system directory Windows reports)', () => {
  it('joins the DLL to an absolute drive path', () => {
    expect(systemDllPath('C:\\Windows\\system32', 'user32.dll')).toBe('C:\\Windows\\system32\\user32.dll');
    expect(systemDllPath('D:\\Win\\System32', 'dwmapi.dll')).toBe('D:\\Win\\System32\\dwmapi.dll');
  });

  it.each([
    '',
    'Windows\\System32', // relative
    'C:Windows\\System32', // drive-relative
    'C:\\', // a bare root, not a directory under it
    '\\\\server\\share\\System32', // UNC
    '\\\\?\\C:\\Windows\\System32', // extended-length prefix
    '\\\\.\\C:\\Windows', // device path
    '\\Windows\\System32', // drive-less
    'C:\\Windows\\..\\Temp', // dot segments
    'C:\\Windows\\System32\\', // trailing separator
    'C:/Windows/System32', // forward slashes
    'C:\\Windows\\\\System32', // doubled separator
  ])('refuses %j', (dir) => {
    expect(() => systemDllPath(dir, 'user32.dll')).toThrow(TypeError);
  });
});

/** A window the user can see right now: an interactive session has at least one (this terminal, the editor). */
function shownWindow(binding: DesktopBinding, handles: readonly Hwnd[]): Hwnd | undefined {
  return handles.find(
    (hwnd) =>
      binding.isTopLevel(hwnd) && binding.isVisible(hwnd) && !binding.isMinimized(hwnd) && !binding.isCloaked(hwnd),
  );
}

// The real koffi binding on this desktop: the prototypes load and answer, and the sensor turns what they return into a
// world the core accepts. Window contents vary per machine, so only shapes are asserted.
describe.runIf(process.platform === 'win32')('Win32 binding (real desktop)', () => {
  it('lists top-level handles and runs every probe through the real calls', () => {
    const binding = createWin32Binding();
    expect(createWin32Binding()).toBe(binding);
    const handles = binding.topLevel();
    expect(handles.length).toBeGreaterThan(0);
    for (const hwnd of handles) {
      expect(Number.isSafeInteger(hwnd)).toBe(true);
      expect(typeof binding.isVisible(hwnd)).toBe('boolean');
      expect(typeof binding.isMinimized(hwnd)).toBe('boolean');
      expect(Number.isInteger(binding.style(hwnd))).toBe(true);
      expect(Number.isInteger(binding.exStyle(hwnd))).toBe(true);
      expect(typeof binding.isCloaked(hwnd)).toBe('boolean');
      expect(typeof binding.className(hwnd)).toBe('string');
    }
    expect(handles.some((hwnd) => binding.isTopLevel(hwnd))).toBe(true);
    expect(handles.some((hwnd) => binding.className(hwnd).length > 0)).toBe(true);
    expect(binding.isTopLevel(0)).toBe(false);
    expect(binding.bounds(0)).toBeNull();
  });

  it('a shown window has non-empty DWM bounds', (ctx) => {
    const binding = createWin32Binding();
    const hwnd = shownWindow(binding, binding.topLevel());
    if (hwnd === undefined) {
      ctx.skip(); // no interactive desktop session (service, locked CI runner)
      return;
    }
    const rect = binding.bounds(hwnd);
    expect(rect).not.toBeNull();
    if (rect === null) return;
    expect(rect.right).toBeGreaterThan(rect.left);
    expect(rect.bottom).toBeGreaterThan(rect.top);
  });

  it('hooks every range and unhooks without throwing', () => {
    const binding = createWin32Binding();
    const hook = binding.hook(WIN_EVENT_RANGES, () => undefined);
    expect(hook).not.toBeNull();
    expect(hook?.failed).toBe(0);
    expect(() => hook?.unhook()).not.toThrow();
  });

  it('gives the sensor a snapshot the core accepts', () => {
    vi.useFakeTimers();
    try {
      const snapshots: (readonly DesktopWindow[])[] = [];
      const workArea = { x: 0, y: 0, width: 16_000, height: 16_000 };
      const sensor = new DesktopSensor({
        binding: createWin32Binding,
        toDip: (rect) => rect,
        workArea: () => workArea,
        ownHandles: () => [],
        onWindows: (windows) => snapshots.push(windows),
      });
      sensor.setRate('slow');
      vi.advanceTimersByTime(0);
      sensor.dispose();
      const windows = snapshots[0];
      expect(windows).toBeDefined();
      expect(
        checkWorld({
          workArea,
          windows: windows ?? [],
          scale: 3,
          scaleFactor: 1,
          layer: 'on-top',
          tzOffsetMin: 0,
        }),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
