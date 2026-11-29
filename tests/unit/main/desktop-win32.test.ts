import { describe, expect, it, vi } from 'vitest';
import { checkWorld } from '../../../src/core/validate.ts';
import type { DesktopWindow } from '../../../src/core/types.ts';
import { DesktopSensor } from '../../../src/main/sensors/desktop.ts';
import { createWin32Binding, system32Path } from '../../../src/main/sensors/desktop.win32.ts';

describe('system32Path (M1-02 security carry-over m1: no bare DLL names)', () => {
  it('builds an absolute System32 path from SystemRoot', () => {
    expect(system32Path('user32.dll', 'D:\\Win')).toBe('D:\\Win\\System32\\user32.dll');
  });

  it.each([undefined, '', 'Windows', '.\\evil', 'System32'])('falls back to C:\\Windows for %j', (root) => {
    expect(system32Path('dwmapi.dll', root)).toBe('C:\\Windows\\System32\\dwmapi.dll');
  });
});

// The real koffi binding on this desktop: the prototypes load and answer, and the sensor turns what they return into a
// world the core accepts. Window contents vary per machine, so only shapes are asserted.
describe.runIf(process.platform === 'win32')('Win32 binding (real desktop)', () => {
  it('lists top-level handles and probes them without throwing', () => {
    const binding = createWin32Binding();
    expect(createWin32Binding()).toBe(binding);
    const handles = binding.topLevel();
    expect(handles.length).toBeGreaterThan(0);
    for (const hwnd of handles) {
      expect(Number.isSafeInteger(hwnd)).toBe(true);
      expect(typeof binding.isVisible(hwnd)).toBe('boolean');
      expect(typeof binding.isCloaked(hwnd)).toBe('boolean');
      expect(typeof binding.className(hwnd)).toBe('string');
    }
    expect(handles.some((hwnd) => binding.isTopLevel(hwnd))).toBe(true);
    expect(binding.isTopLevel(0)).toBe(false);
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
