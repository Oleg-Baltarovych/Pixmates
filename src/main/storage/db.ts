// The SQLite database `pixmates.db` (ADR 008, plan M1-19, SPEC §4.5): the only module that imports `node:sqlite`.
// M1 keeps per-character mood here (settings stay in electron-store); M2 adds history and memory through new
// migrations. Values are stored exactly as the core emits them: mood and affinity unrounded, `updated_at` = the core's
// stamp of the last gain, never the time of the write (mood drift is computed from it, `core/mood.ts`).
// Opening is never destructive by surprise: a file SQLite calls corrupt (not a database, or `quick_check` fails) is
// copied to the one backup slot and replaced; a file that cannot be opened for another reason (permissions, a lock, a
// directory in its place) is left alone and mood is not saved this session; a file from a newer app version is opened
// read-only. Logs name the reason and SQLite's result code, never file contents or stored values.
// Pragmas: `journal_mode = WAL` + `synchronous = NORMAL` (ADR 008): a commit is one sequential WAL append with no
// fsync, durable across an app crash; a power cut may lose the last commit, which for debounced mood is a few seconds
// of petting. The busy timeout covers a checkpoint or an outside reader holding the lock for a moment.
import { copyFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { MOOD_RANGE } from '../../content/mood.ts';
import type { CharacterId, MoodState } from '../../core/types.ts';
import { PACK_ID } from '../../shared/pack.ts';
import { MIGRATIONS } from './migrations/index.ts';

/** `PRAGMA user_version` after the last migration; bump with a new migration and fixture (/db-migration). */
export const DB_VERSION = 1;
export const DB_FILE = 'pixmates.db';
/** The one backup slot: the last corrupt file, copied (overwriting the slot) before it is replaced. */
export const DB_BACKUP_FILE = `${DB_FILE}.bak`;
/** Sidecar files of the WAL journal, removed with a corrupt database so they are not replayed into the new one. */
const SIDECARS = ['-wal', '-shm'] as const;
const BUSY_TIMEOUT_MS = 1_000;

/**
 * Whether a write reaches the disk, for the settings UI (M1-22): `persistent` — it does; `read-only` — the file is
 * from a newer version and stays as written; `unavailable` — the file could not be opened or migrated (for the rest
 * of the session); `write-failed` — the last write failed (the next one tries again).
 */
export type DbPersistence = 'persistent' | 'read-only' | 'unavailable' | 'write-failed';

export interface Db {
  /** The stored mood of a character; undefined when there is none (or it cannot be read): a new character. */
  loadMood(id: CharacterId): MoodState | undefined;
  /**
   * Upserts each mood exactly as given, in one transaction. Throws on a value outside the schema (a caller bug) or
   * after `close`; a disk error is logged once and shows in `persistence()`.
   */
  saveMoods(entries: readonly (readonly [CharacterId, MoodState])[]): void;
  persistence(): DbPersistence;
  /** Closes the file (checkpoints the WAL). Idempotent; call on quit after the last flush. */
  close(): void;
}

export interface DbOptions {
  /** Directory of `pixmates.db`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
}

const moodValue = z.number().min(MOOD_RANGE.min).max(MOOD_RANGE.max);
const moodSchema = z.object({ mood: moodValue, affinity: moodValue, updatedAt: z.int() });
const idSchema = z.string().regex(PACK_ID);
const rowSchema = z.object({ mood: moodValue, affinity: moodValue, updated_at: z.int() });

/** Primary SQLite result codes (https://sqlite.org/rescode.html) named in logs; the extended code's low byte. */
const SQLITE_CODES: Readonly<Record<number, string>> = {
  1: 'SQLITE_ERROR',
  5: 'SQLITE_BUSY',
  8: 'SQLITE_READONLY',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  19: 'SQLITE_CONSTRAINT',
  26: 'SQLITE_NOTADB',
};
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

type Report = (why: string) => void;

type Inspected =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly why: string }
  | { readonly kind: 'ok'; readonly db: DatabaseSync; readonly version: number };

interface Connection {
  readonly db: DatabaseSync | undefined;
  readonly state: DbPersistence;
}

export function openDb({ dir, log }: DbOptions): Db {
  const report: Report = (why) => {
    log(`[db] ${DB_FILE} ${why}`);
  };
  const path = join(dir, DB_FILE);
  let { db, state } = connect(path, report);
  let closed = false;

  return {
    persistence: () => state,
    loadMood(id) {
      if (db === undefined) return undefined;
      let row: unknown;
      try {
        row = db
          .prepare('SELECT mood, affinity, updated_at FROM character_state WHERE character_id = ?')
          .get(idSchema.parse(id));
      } catch (error) {
        report(`mood not read (${errorCode(error)}): a new-character mood is used`);
        return undefined;
      }
      if (row === undefined) return undefined;
      const parsed = rowSchema.safeParse(row);
      if (!parsed.success) {
        report('has an invalid character_state row: a new-character mood is used');
        return undefined;
      }
      const { mood, affinity, updated_at: updatedAt } = parsed.data;
      return { mood, affinity, updatedAt };
    },
    saveMoods(entries) {
      if (closed) throw new Error('[db] saveMoods after close');
      const rows = entries.map(([id, mood]) => {
        const parsedId = idSchema.safeParse(id);
        const parsedMood = moodSchema.safeParse(mood);
        if (!parsedId.success || !parsedMood.success) throw new TypeError('[db] a mood outside the schema');
        return [parsedId.data, parsedMood.data] as const;
      });
      if (db === undefined || state === 'read-only') return;
      const writer = db;
      try {
        transaction(writer, () => {
          const upsert = writer.prepare(
            `INSERT INTO character_state (character_id, mood, affinity, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (character_id) DO UPDATE
             SET mood = excluded.mood, affinity = excluded.affinity, updated_at = excluded.updated_at`,
          );
          for (const [id, { mood, affinity, updatedAt }] of rows) upsert.run(id, mood, affinity, updatedAt);
        });
        if (state === 'write-failed') report('saved again');
        state = 'persistent';
      } catch (error) {
        if (state !== 'write-failed') report(`not saved (${errorCode(error)})`);
        state = 'write-failed';
      }
    },
    close() {
      closed = true;
      if (db?.isOpen === true) db.close();
      db = undefined;
    },
  };
}

function connect(path: string, report: Report): Connection {
  let inspected: Inspected;
  try {
    inspected = inspect(path);
  } catch (error) {
    report(`cannot be opened (${errorCode(error)}): mood is not saved this session`);
    return { db: undefined, state: 'unavailable' };
  }
  if (inspected.kind === 'corrupt') {
    report(`is corrupt (${inspected.why}): replaced with a new database`);
    if (!replace(path, report)) return { db: undefined, state: 'unavailable' };
  }
  if (inspected.kind === 'ok' && inspected.version > DB_VERSION) {
    inspected.db.close();
    report(`is from a newer version (${String(inspected.version)} > ${String(DB_VERSION)}): opened read-only`);
    try {
      return { db: new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS }), state: 'read-only' };
    } catch (error) {
      report(`cannot be opened read-only (${errorCode(error)})`);
      return { db: undefined, state: 'unavailable' };
    }
  }
  let db: DatabaseSync | undefined;
  try {
    db = inspected.kind === 'ok' ? inspected.db : new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    migrate(db, inspected.kind === 'ok' ? inspected.version : 0);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    return { db, state: 'persistent' };
  } catch (error) {
    db?.close();
    report(`cannot be prepared (${errorCode(error)}): left as it is, mood is not saved this session`);
    return { db: undefined, state: 'unavailable' };
  }
}

/**
 * Opens an existing file read-write without writing to it and reads its version. Throws for a file that cannot be
 * opened for a reason other than corruption.
 */
function inspect(path: string): Inspected {
  try {
    statSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    const version = z.int().min(0).parse(db.prepare('PRAGMA user_version').get()?.['user_version']);
    // Reads every page of a small file; its messages may quote structure, so only the verdict is kept.
    const check = db.prepare('PRAGMA quick_check(1)').all();
    if (check.length !== 1 || check[0]?.['quick_check'] !== 'ok') {
      db.close();
      return { kind: 'corrupt', why: 'quick_check failed' };
    }
    return { kind: 'ok', db, version };
  } catch (error) {
    if (db?.isOpen === true) db.close();
    const primary = primaryCode(error);
    if (primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB) return { kind: 'corrupt', why: errorCode(error) };
    throw error;
  }
}

/** Copies the corrupt file to the backup slot (best effort) and removes it with its WAL sidecars; false if it stays. */
function replace(path: string, report: Report): boolean {
  try {
    copyFileSync(path, join(dirname(path), DB_BACKUP_FILE));
  } catch (error) {
    report(`not backed up (${errorCode(error)})`);
  }
  try {
    for (const suffix of ['', ...SIDECARS]) rmSync(`${path}${suffix}`, { force: true });
    return true;
  } catch (error) {
    report(`not removed (${errorCode(error)}): mood is not saved this session`);
    return false;
  }
}

/** Applies every migration above `from`, each with its version bump in one transaction. */
function migrate(db: DatabaseSync, from: number): void {
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    transaction(db, () => {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${String(migration.version)}`);
    });
  }
}

/** `node:sqlite` has no transaction helper (ADR 008): `fn` commits as a whole or rolls back and rethrows. */
function transaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function primaryCode(error: unknown): number | undefined {
  const errcode = error instanceof Error && 'errcode' in error ? error.errcode : undefined;
  // The low byte of an extended result code is its primary code.
  return typeof errcode === 'number' ? errcode & 0xff : undefined;
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const primary = primaryCode(error);
  if (primary !== undefined) return SQLITE_CODES[primary] ?? `SQLITE_${String(primary)}`;
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
