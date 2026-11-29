// Sensors → core wiring (plan M1-22): the desktop window sensor (M1-20) and the user-idle / power sensor (M1-21) feed
// the stage controller, and the core's `SetSensing` drives both cadences. Created after app `ready` (powerMonitor and
// screen exist only then); the first `setRate` happens in the same tick (`onSensing` calls back at once when the core
// exists), so a lock between ready and the first `SetSensing` cannot be missed. Nothing here reaches a renderer or a
// log: presence and window data stay in main.
import type { Sensing } from '../../core/sensing.ts';
import type { DesktopWindow, PowerState } from '../../core/types.ts';
import { DesktopSensor, hwndOf, type DesktopSensorDeps, type Hwnd } from '../sensors/desktop.ts';
import { IdleSensor, type PowerBinding } from '../sensors/idle.ts';

/** What the sensors report to (the `StageController` methods). */
export interface SensingTarget {
  onSensing(sink: (sensing: Sensing) => void): void;
  onWindows(windows: readonly DesktopWindow[]): void;
  onUserIdle(idleMs: number): void;
  onPower(state: PowerState): void;
}

export interface SensorDeps {
  readonly desktop: Omit<DesktopSensorDeps, 'onWindows'>;
  /** Electron's `powerMonitor` (after ready). */
  readonly monitor: PowerBinding;
}

export interface Sensors {
  /** Display metrics changed or the stage moved to another display: re-list the windows. */
  refresh(): void;
  /** Quit teardown: every hook, listener and timer of both sensors removed. Idempotent. */
  dispose(): void;
}

export function connectSensors(target: SensingTarget, { desktop: desktopDeps, monitor }: SensorDeps): Sensors {
  const desktop = new DesktopSensor({
    ...desktopDeps,
    onWindows: (windows) => {
      target.onWindows(windows);
    },
  });
  const idle = new IdleSensor({
    monitor,
    onIdle: (idleMs) => {
      target.onUserIdle(idleMs);
    },
    onPower: (state) => {
      target.onPower(state);
    },
  });
  target.onSensing((sensing) => {
    desktop.setRate(sensing.desktop);
    idle.setRate(sensing.idle);
  });
  return {
    refresh: () => {
      desktop.refresh();
    },
    dispose: () => {
      // The sink stays registered but drives disposed sensors, which ignore every later rate.
      desktop.dispose();
      idle.dispose();
    },
  };
}

/** `DesktopSensorDeps.ownHandles` from the native handles of the Pixmates windows (`getNativeWindowHandle`). */
export function ownHandles(handles: readonly (Buffer | undefined)[]): readonly Hwnd[] {
  return handles.flatMap((handle) => {
    const hwnd = handle === undefined ? undefined : hwndOf(handle);
    return hwnd === undefined ? [] : [hwnd];
  });
}
