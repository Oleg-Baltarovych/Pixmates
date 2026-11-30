import type { PowerMonitor } from 'electron';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { IDLE_POLL_MS } from '../../../src/content/idle.ts';
import { USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import type { PowerState } from '../../../src/core/types.ts';
import {
  IdleSensor,
  POWER_EVENTS,
  type IdleSensorDeps,
  type PowerBinding,
  type PowerEventName,
} from '../../../src/main/sensors/idle.ts';

/** A fake `powerMonitor`: idle seconds set by the test, listeners kept per event, `emit` delivers like Electron. */
function fakeMonitor() {
  const state = {
    /** What `getSystemIdleTime` answers; `unknown` so a test can hand back a non-number like a broken binding. */
    idleSeconds: 0 as unknown,
    idleThrows: false,
    /** `on` throws for this event (the listener is not added). */
    onThrowsFor: undefined as PowerEventName | undefined,
    removeThrows: false,
    removals: 0,
    polls: 0,
    listeners: new Map<PowerEventName, Set<() => void>>(),
  };
  const monitor: PowerBinding = {
    getSystemIdleTime: () => {
      state.polls++;
      if (state.idleThrows) throw new Error('GetLastInputInfo failed');
      // The binding's declared type; the sensor must still check it at run time.
      return state.idleSeconds as number;
    },
    on: (event, listener) => {
      if (state.onThrowsFor === event) throw new Error('on failed');
      const set = state.listeners.get(event) ?? new Set();
      set.add(listener);
      state.listeners.set(event, set);
    },
    removeListener: (event, listener) => {
      state.removals++;
      if (state.removeThrows) throw new Error('removeListener failed');
      state.listeners.get(event)?.delete(listener);
    },
  };
  const emit = (event: PowerEventName): void => {
    for (const listener of [...(state.listeners.get(event) ?? [])]) listener();
  };
  const listenerCount = (): number => [...state.listeners.values()].reduce((n, set) => n + set.size, 0);
  return { state, monitor, emit, listenerCount };
}

function makeSensor(overrides: Partial<IdleSensorDeps> = {}) {
  const fake = fakeMonitor();
  const idle: number[] = [];
  const power: PowerState[] = [];
  const warn = vi.fn<(message: string) => void>();
  const sensor = new IdleSensor({
    monitor: fake.monitor,
    onIdle: (ms) => idle.push(ms),
    onPower: (p) => power.push(p),
    warn,
    ...overrides,
  });
  return { sensor, fake, idle, power, warn };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('IDLE_POLL_MS', () => {
  /** rules/main.md "system every 2–5 s": the upper end of "a few seconds". */
  const FEW_SECONDS_MS = 5_000;
  /** A stale slow report may delay sleep by under this share of `USER_IDLE_SLEEP_MS` (< 2 %). */
  const MAX_SLEEP_DELAY_SHARE = 1 / 60;

  it('polls fast more often than slow, and slow within a few seconds (a stale report decides sleep)', () => {
    expect(IDLE_POLL_MS.fast).toBeLessThan(IDLE_POLL_MS.slow);
    expect(IDLE_POLL_MS.slow).toBeLessThanOrEqual(FEW_SECONDS_MS);
    expect(IDLE_POLL_MS.slow).toBeLessThan(USER_IDLE_SLEEP_MS * MAX_SLEEP_DELAY_SHARE);
  });
});

describe('IdleSensor cadence', () => {
  it('is off until asked: no poll, no timer, no listener', () => {
    const { fake } = makeSensor();
    vi.advanceTimersByTime(60_000);
    expect(fake.state.polls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.listenerCount()).toBe(0);
  });

  it('off → slow reports in the next timer turn, then every slow period, in ms', () => {
    const { sensor, fake, idle } = makeSensor();
    fake.state.idleSeconds = 7;
    sensor.setRate('slow');
    expect(idle).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(idle).toEqual([7_000]);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow - 1);
    expect(idle).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(idle).toEqual([7_000, 7_000]);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow * 3);
    expect(idle).toHaveLength(5);
  });

  it('fast polls every fast period', () => {
    const { sensor, idle } = makeSensor();
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast * 4);
    expect(idle).toHaveLength(5);
  });

  it('off → fast reports user-idle immediately, not after a period', () => {
    const { sensor, fake, idle } = makeSensor();
    fake.state.idleSeconds = 400;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(idle).toEqual([400_000]);
  });

  it('slow → fast reports immediately, not after the pending slow period', () => {
    const { sensor, fake, idle } = makeSensor();
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow / 2);
    fake.state.idleSeconds = 301;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(idle).toEqual([0, 301_000]);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast);
    expect(idle).toHaveLength(3);
  });

  it('fast → slow keeps one timer and next polls a slow period later', () => {
    const { sensor, idle } = makeSensor();
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    sensor.setRate('slow');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow - 1);
    expect(idle).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(idle).toHaveLength(2);
  });

  it('the same rate again does not restart the period', () => {
    const { sensor, idle } = makeSensor();
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow - 1);
    sensor.setRate('slow');
    vi.advanceTimersByTime(1);
    expect(idle).toHaveLength(2);
  });

  it('off stops the timer and removes the power listeners; on again re-adds them once', () => {
    const { sensor, fake, idle, power } = makeSensor();
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(fake.listenerCount()).toBe(POWER_EVENTS.length);
    sensor.setRate('off');
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.listenerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    fake.emit('lock-screen');
    expect(idle).toHaveLength(1);
    expect(power).toEqual([]);
    sensor.setRate('fast');
    sensor.setRate('slow');
    expect(fake.listenerCount()).toBe(POWER_EVENTS.length);
  });

  it('off before the first poll ran sends nothing', () => {
    const { sensor, fake } = makeSensor();
    sensor.setRate('fast');
    sensor.setRate('off');
    vi.advanceTimersByTime(10_000);
    expect(fake.state.polls).toBe(0);
  });
});

describe('IdleSensor re-entrancy (setRate / dispose from inside onIdle)', () => {
  it('setRate(slow) during a fast poll leaves one timer, a slow period out', () => {
    const idle: number[] = [];
    // `made` is read only when a poll runs, after it is assigned.
    const made = makeSensor({
      onIdle: (ms) => {
        idle.push(ms);
        made.sensor.setRate('slow');
      },
    });
    made.sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(idle).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow - 1);
    expect(idle).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(idle).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(['off', 'dispose'] as const)('%s during a poll leaves no timer and no listener', (how) => {
    const idle: number[] = [];
    // `made` is read only when a poll runs, after it is assigned.
    const made = makeSensor({
      onIdle: (ms) => {
        idle.push(ms);
        if (how === 'off') made.sensor.setRate('off');
        else made.sensor.dispose();
      },
    });
    made.sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(idle).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(made.fake.listenerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(idle).toHaveLength(1);
  });
});

describe('IdleSensor power events', () => {
  it('reports lock, unlock, suspend and resume as the core PowerState', () => {
    const { sensor, fake, power } = makeSensor();
    sensor.setRate('slow');
    fake.emit('lock-screen');
    fake.emit('suspend');
    fake.emit('resume');
    fake.emit('unlock-screen');
    expect(power).toEqual(['lock', 'suspend', 'resume', 'unlock']);
  });

  it('listens to exactly the four events, once each', () => {
    const { sensor, fake } = makeSensor();
    sensor.setRate('slow');
    sensor.setRate('fast');
    expect([...fake.state.listeners.keys()].sort()).toEqual(
      ['lock-screen', 'resume', 'suspend', 'unlock-screen'].sort(),
    );
    for (const set of fake.state.listeners.values()) expect(set.size).toBe(1);
  });

  it.each([
    ['resume', 'resume'],
    ['unlock-screen', 'unlock'],
  ] as const)('%s reports the event, then polls at once (a pre-suspend idle time must not linger)', (event, state) => {
    const { sensor, fake, idle, power } = makeSensor();
    fake.state.idleSeconds = 400;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast / 2);
    fake.state.idleSeconds = 0;
    fake.emit(event);
    expect(power).toEqual([state]);
    expect(idle).toEqual([400_000]);
    vi.advanceTimersByTime(0);
    expect(idle).toEqual([400_000, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast - 1);
    expect(idle).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(idle).toHaveLength(3);
  });

  it.each(['lock-screen', 'suspend'] as const)('%s does not poll early', (event) => {
    const { sensor, fake, idle } = makeSensor();
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    fake.emit(event);
    vi.advanceTimersByTime(IDLE_POLL_MS.slow - 1);
    expect(idle).toHaveLength(1);
  });

  it('a listener whose on() threw is warned once and never removed', () => {
    const { sensor, fake, power, warn } = makeSensor();
    fake.state.onThrowsFor = 'suspend';
    sensor.setRate('slow');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount()).toBe(POWER_EVENTS.length - 1);
    fake.emit('lock-screen');
    expect(power).toEqual(['lock']);
    sensor.setRate('off');
    expect(fake.state.removals).toBe(POWER_EVENTS.length - 1);
    expect(fake.listenerCount()).toBe(0);
  });

  it('a throwing power consumer is warned once and never throws into the emitter', () => {
    const { sensor, fake, warn } = makeSensor({
      onPower: () => {
        throw new Error('consumer');
      },
    });
    sensor.setRate('slow');
    expect(() => {
      fake.emit('lock-screen');
      fake.emit('unlock-screen');
    }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('IdleSensor failures', () => {
  it('a throwing getSystemIdleTime is warned once, skipped, and polling goes on', () => {
    const { sensor, fake, idle, warn } = makeSensor();
    fake.state.idleThrows = true;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast * 2);
    expect(idle).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).not.toContain('GetLastInputInfo');
    fake.state.idleThrows = false;
    fake.state.idleSeconds = 3;
    vi.advanceTimersByTime(IDLE_POLL_MS.fast);
    expect(idle).toEqual([3_000]);
  });

  it('passes a fractional idle time through in ms (the core takes any finite ms ≥ 0)', () => {
    const { sensor, fake, idle, warn } = makeSensor();
    fake.state.idleSeconds = 0.0015;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(idle).toEqual([1.5]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, '5', null, true])(
    'drops an unusable idle time (%s s) with one warning',
    (seconds) => {
      const { sensor, fake, idle, warn } = makeSensor();
      fake.state.idleSeconds = seconds;
      sensor.setRate('fast');
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(IDLE_POLL_MS.fast);
      expect(idle).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it('a throwing idle consumer is warned once and polling goes on', () => {
    const onIdle = vi.fn<(ms: number) => void>(() => {
      throw new Error('consumer');
    });
    const { sensor, warn } = makeSensor({ onIdle });
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(IDLE_POLL_MS.fast * 2);
    expect(onIdle).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('IdleSensor dispose', () => {
  it('removes every listener and leaves no timer; later calls do nothing', () => {
    const { sensor, fake, idle, power } = makeSensor();
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    sensor.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.listenerCount()).toBe(0);
    sensor.setRate('slow');
    sensor.dispose();
    vi.advanceTimersByTime(60_000);
    fake.emit('resume');
    expect(idle).toHaveLength(1);
    expect(power).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.listenerCount()).toBe(0);
  });

  it('finishes even when removing a listener throws, and the sensor stays silent', () => {
    const { sensor, fake, power } = makeSensor();
    sensor.setRate('slow');
    fake.state.removeThrows = true;
    expect(() => {
      sensor.dispose();
    }).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    fake.emit('lock-screen');
    expect(power).toEqual([]);
  });
});

describe('PowerBinding', () => {
  it("is satisfied by Electron's powerMonitor", () => {
    expectTypeOf<PowerMonitor>().toExtend<PowerBinding>();
  });
});
