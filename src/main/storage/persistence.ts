// Whether a store's writes reach the disk, shown by the settings UI (M1-22) as "changes not saved" when not
// `persistent`. Shared by `settings.ts` and `db.ts`; each store documents what `unavailable` means for it.

/**
 * `persistent` — writes reach the disk; `read-only` — the file is from a newer version and stays as written;
 * `unavailable` — the file could not be opened or prepared; `write-failed` — the last write failed (the next one
 * tries again).
 */
export type StoragePersistence = 'persistent' | 'read-only' | 'unavailable' | 'write-failed';
