// Whether a store's writes reach the disk, shown by the settings UI (M1-22) as "changes not saved" when not
// `persistent`. Shared by `settings.ts` and `db.ts`; each store documents what `unavailable` means for it.

/**
 * `persistent` — writes reach the disk; `read-only` — the file is from a newer version and stays as written;
 * `unavailable` — the file could not be opened or prepared; `write-failed` — the last write failed (the next one
 * tries again).
 */
export type StoragePersistence = 'persistent' | 'read-only' | 'unavailable' | 'write-failed';

/** A store as the "changes not saved" note reads it (`SettingsStore`, `Db`). */
export interface Persisting {
  persistence(): StoragePersistence;
}

/**
 * `name: state` of every store whose changes do not reach the disk now, in the given order; empty = all saved. Main
 * logs it at start (M1-22); the tray / settings UI shows it as "changes not saved" (M1-23, M5).
 */
export function unsavedStores(stores: Readonly<Record<string, Persisting>>): readonly string[] {
  return Object.entries(stores).flatMap(([name, store]) => {
    const state = store.persistence();
    return state === 'persistent' ? [] : [`${name}: ${state}`];
  });
}
