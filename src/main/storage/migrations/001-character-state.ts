// Migration 001 (plan M1-19, SPEC §4.5): per-character mood. Forward-only and frozen once released: a change is a new
// migration (/db-migration). `mood` and `affinity` are REAL, stored unrounded as the core emits them; `updated_at` is
// the core's stamp of the last gain (ms), never the flush time. STRICT makes SQLite refuse a value of the wrong type.
// No range CHECK: the range is content (`MOOD_RANGE`) and may change without a migration; `db.ts` validates it.
// Plain CREATE (no IF NOT EXISTS): a table already in the way fails the migration's transaction instead of hiding a
// different shape; the runner applies a migration only below its version, so it never runs twice.
import type { Migration } from './index.ts';

export const characterState: Migration = {
  version: 1,
  sql: `
    CREATE TABLE character_state (
      character_id TEXT PRIMARY KEY NOT NULL,
      mood REAL NOT NULL,
      affinity REAL NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `,
};
