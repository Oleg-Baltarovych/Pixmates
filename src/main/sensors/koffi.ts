// The one koffi instance of main (ADR 014, 016). koffi's configuration is process-wide and frozen once any library is
// loaded, so every binding (`desktop.win32.ts`, `system.win32.ts`) gets koffi here: required lazily (a missing or
// refused native module throws to the caller, which degrades its sensor) and configured before the first `load`.
import { createRequire } from 'node:module';
import type Koffi from 'koffi';

/**
 * koffi preallocates a stack and a heap block for synchronous calls (doc/misc.md), counted in private bytes. The calls
 * pass a few ints and structs ≤ 568 bytes (`PROCESSENTRY32W`); spike S4 measured ≈ +0.33 MB in-process with these sizes
 * (the defaults cost ≈ +3 MB).
 */
const KOFFI_SYNC_STACK = 256 * 1024;
const KOFFI_SYNC_HEAP = 64 * 1024;

let instance: typeof Koffi | undefined;

/** koffi, configured; throws when the native module cannot load. */
export function loadKoffi(): typeof Koffi {
  if (instance) return instance;
  // koffi's CommonJS entry (stays in app.asar; only `koffi.node` is unpacked). A created `require` returns `any`;
  // this one cast at the module boundary gives it koffi's own published type (its CJS export carries `default`).
  const koffi = (createRequire(import.meta.url)('koffi') as { default: typeof Koffi }).default;
  koffi.config({ ...koffi.config(), sync_stack_size: KOFFI_SYNC_STACK, sync_heap_size: KOFFI_SYNC_HEAP });
  instance = koffi;
  return koffi;
}
