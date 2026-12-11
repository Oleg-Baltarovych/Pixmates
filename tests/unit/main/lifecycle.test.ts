import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDebugLaunch } from '../../../src/main/app/launch-guard.ts';
import { registerLifecycle, settledWithin, type LifecycleApp } from '../../../src/main/app/lifecycle.ts';

function fakeApp(): {
  app: LifecycleApp;
  emit: (event: string) => { prevented: boolean };
  markReady: () => void;
  quits: () => number;
} {
  const listeners = new Map<string, (event: { preventDefault(): void }) => void>();
  let markReady = (): void => undefined;
  let quits = 0;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const app: LifecycleApp = {
    on: (event: string, listener: (event: { preventDefault(): void }) => void) => listeners.set(event, listener),
    whenReady: () => ready,
    quit: () => {
      quits++;
    },
  };
  const emit = (event: string): { prevented: boolean } => {
    const result = { prevented: false };
    listeners.get(event)?.({
      preventDefault: () => {
        result.prevented = true;
      },
    });
    return result;
  };
  return { app, emit, markReady, quits: () => quits };
}

function hooks() {
  const teardown = vi.fn();
  return {
    teardown,
    ready: vi.fn(() => teardown),
    secondInstance: vi.fn(),
    beforeQuit: vi.fn(),
    willQuit: vi.fn(),
  };
}

describe('registerLifecycle', () => {
  it('ignores a second instance before ready (no screen/window access)', async () => {
    const { app, emit, markReady } = fakeApp();
    const h = hooks();
    const done = registerLifecycle(app, h);
    emit('second-instance');
    expect(h.secondInstance).not.toHaveBeenCalled();
    expect(h.ready).not.toHaveBeenCalled();
    markReady();
    await done;
    emit('second-instance');
    expect(h.secondInstance).toHaveBeenCalledTimes(1);
  });

  it('quit before ready skips the ready teardown and never runs ready', async () => {
    const { app, emit, markReady } = fakeApp();
    const h = hooks();
    const done = registerLifecycle(app, h);
    emit('before-quit');
    expect(h.beforeQuit).toHaveBeenCalledTimes(1);
    markReady();
    await done;
    expect(h.ready).not.toHaveBeenCalled();
    expect(h.teardown).not.toHaveBeenCalled();
  });

  it('tears down what ready set up on before-quit, once', async () => {
    const { app, emit, markReady } = fakeApp();
    const h = hooks();
    const done = registerLifecycle(app, h);
    markReady();
    await done;
    emit('before-quit');
    emit('before-quit');
    emit('will-quit');
    expect(h.teardown).toHaveBeenCalledTimes(1);
    expect(h.beforeQuit).toHaveBeenCalledTimes(2);
    expect(h.willQuit).toHaveBeenCalledTimes(1);
  });
});

describe('registerLifecycle: an async teardown (quit order, M4-10 review)', () => {
  it('holds the quit until the teardown settles, then runs beforeQuit once and quits again', async () => {
    const { app, emit, markReady, quits } = fakeApp();
    let finish = (): void => undefined;
    const order: string[] = [];
    const teardown = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            order.push('teardown settled');
            resolve();
          };
        }),
    );
    const h = { ...hooks(), ready: vi.fn(() => teardown), beforeQuit: vi.fn(() => order.push('beforeQuit')) };
    const done = registerLifecycle(app, h);
    markReady();
    await done;
    expect(emit('before-quit').prevented).toBe(true);
    // A second quit request while it drains waits too, and tears nothing down twice.
    expect(emit('before-quit').prevented).toBe(true);
    await Promise.resolve();
    expect(h.beforeQuit).not.toHaveBeenCalled();
    expect(quits()).toBe(0);
    finish();
    await vi.waitFor(() => {
      expect(quits()).toBe(1);
    });
    // `app.quit()` emits before-quit again: this time it goes through and beforeQuit (the DB close) runs once.
    expect(emit('before-quit').prevented).toBe(false);
    expect(order).toEqual(['teardown settled', 'beforeQuit']);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('a teardown that rejects still lets the quit go on', async () => {
    const { app, emit, markReady, quits } = fakeApp();
    const h = { ...hooks(), ready: vi.fn(() => () => Promise.reject(new Error('close failed'))) };
    const done = registerLifecycle(app, h);
    markReady();
    await done;
    expect(emit('before-quit').prevented).toBe(true);
    await vi.waitFor(() => {
      expect(quits()).toBe(1);
    });
    expect(emit('before-quit').prevented).toBe(false);
    expect(h.beforeQuit).toHaveBeenCalledTimes(1);
  });
});

describe('settledWithin', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves when the promise settles, or after the cap when it hangs (never rejects)', async () => {
    vi.useFakeTimers();
    let settled = false;
    void settledWithin(new Promise<void>(() => undefined), 2_000).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await expect(settledWithin(Promise.reject(new Error('x')), 2_000)).resolves.toBe('settled');
    await expect(settledWithin(Promise.resolve(), 2_000)).resolves.toBe('settled');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a hang as timed-out', async () => {
    vi.useFakeTimers();
    const result = settledWithin(new Promise<void>(() => undefined), 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toBe('timed-out');
  });
});

describe('isDebugLaunch', () => {
  const none = (): boolean => false;
  it.each([
    [['Pixmates.exe', '--inspect'], none],
    [['Pixmates.exe', '--inspect-brk=9229'], none],
    [['Pixmates.exe', '--inspect-port=0'], none],
    [['Pixmates.exe', '--remote-debugging-port=9222'], none],
    [['Pixmates.exe', '--remote-debugging-pipe'], none],
    [['Pixmates.exe'], (name: string) => name === 'remote-debugging-port'],
  ])('flags %j', (argv, hasSwitch) => {
    expect(isDebugLaunch(argv, hasSwitch)).toBe(true);
  });

  it('allows a normal or perf launch', () => {
    expect(isDebugLaunch(['Pixmates.exe', '--perf-seed=1'], none)).toBe(false);
    expect(isDebugLaunch(['Pixmates.exe', '--remote-debugging-portal'], none)).toBe(false);
  });
});
