// App lifecycle wiring (plan M0-02/07, review fix A1). `screen`, `BrowserWindow`, `Tray` and `globalShortcut` exist
// only after ready, so the handlers that use them are gated on ready here, in one testable seam. The ready teardown may
// return a promise (the companion listener's close, M4-10 review): the quit is then held (`preventDefault`) until it
// settles, and `beforeQuit` (which closes the DB) runs only after it, on the `app.quit()` that resumes the quit.

/** Structural slice of Electron's `app` (lets tests pass a fake). */
// Separate overloads on purpose: Electron's `App.on` is overloaded per event, and only per-event signatures make
// the real `app` assignable to this interface.
export interface LifecycleApp {
  on(event: 'second-instance', listener: () => void): unknown;
  on(event: 'before-quit', listener: (event: QuitEvent) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/unified-signatures -- per-event overloads match Electron's App.on
  on(event: 'will-quit', listener: () => void): unknown;
  // eslint-disable-next-line @typescript-eslint/unified-signatures -- per-event overloads match Electron's App.on
  on(event: 'window-all-closed', listener: () => void): unknown;
  whenReady(): Promise<unknown>;
  quit(): void;
}

/** The slice of Electron's `before-quit` event used here. */
export interface QuitEvent {
  preventDefault(): void;
}

/** The ready teardown: sync, or a promise the quit waits for (the caller bounds it: `settledWithin`). */
export type Teardown = () => Promise<void> | undefined;

export interface LifecycleHooks {
  /** Runs once after ready (never after a quit started); returns the teardown of what it set up (display
   * listeners, …), which runs on `before-quit`. */
  readonly ready: () => Teardown;
  /** A second launch; called only once `ready` has run. */
  readonly secondInstance: () => void;
  /** `before-quit`, after the ready teardown (and after its promise settled): IPC, DB, windows. Safe before ready. */
  readonly beforeQuit: () => void;
  readonly willQuit: () => void;
}

export function registerLifecycle(app: LifecycleApp, hooks: LifecycleHooks): Promise<void> {
  let teardown: Teardown | undefined;
  let quitting = false;
  let draining = false;
  app.on('second-instance', () => {
    if (teardown) hooks.secondInstance();
  });
  app.on('before-quit', (event) => {
    if (draining) {
      event.preventDefault();
      return;
    }
    quitting = true;
    const pending = teardown?.();
    teardown = undefined;
    if (pending === undefined) {
      hooks.beforeQuit();
      return;
    }
    event.preventDefault();
    draining = true;
    void pending
      .catch(() => undefined)
      .then(() => {
        draining = false;
        app.quit();
      });
  });
  app.on('will-quit', () => {
    hooks.willQuit();
  });
  // A tray app: closing every window must not quit it (quit comes from the tray).
  app.on('window-all-closed', () => undefined);
  return app.whenReady().then(() => {
    if (!quitting) teardown = hooks.ready();
  });
}

/** Resolves when `promise` settles (`settled`, a rejection included) or after `ms` (`timed-out`); never rejects. */
export function settledWithin(promise: Promise<unknown>, ms: number): Promise<'settled' | 'timed-out'> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed-out');
    }, ms);
  });
  const done = promise.then(
    () => 'settled' as const,
    () => 'settled' as const,
  );
  return Promise.race([done, cap]).finally(() => {
    clearTimeout(timer);
  });
}
