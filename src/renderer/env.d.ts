/// <reference types="vite/client" />
import type { WindowApis } from '../shared/ipc.ts';

declare global {
  interface Window {
    /** Exposed by the window's preload (src/preload/<role>.ts); read it typed through `shared/window-api.ts`. */
    readonly pixmates: WindowApis[keyof WindowApis];
  }
}
