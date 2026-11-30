// The SQLite database `pixmates.db` (ADR 008, plan M1-19, SPEC §4.5): the only module that imports `node:sqlite`.
// M1 keeps per-character mood here (settings stay in electron-store); M2 adds history and memory through new
// migrations. Values are stored exactly as the core emits them: mood and affinity unrounded, `updated_at` = the core's
// stamp of the last gain, never the time of the write (mood drift is computed from it, `core/mood.ts`).
// Opening is never destructive by surprise. An existing file is first opened read-only to read its version: a file
// from a newer app version stays read-only and is never checked, written, checkpointed or replaced. Only a file this
// version knows is checked (`quick_check`) and reopened read-write. A file SQLite calls corrupt is copied (with its
// `-wal`) to the one backup slot and replaced; when the copy fails it is left alone. A file that cannot be opened for
// another reason (permissions, a lock, a directory in its place) is left alone. In both cases mood is not saved this
// session (`unavailable` is final in M1, see CONTEXT). Logs name the reason and SQLite's result code, never file
// contents or stored values.
// Pragmas: `journal_mode = WAL` + `synchronous = NORMAL` (ADR 008): a commit is one sequential WAL append with no
// fsync, durable across an app crash; a power cut may lose the last commit, which for debounced mood is a few seconds
// of petting. The busy timeout covers a checkpoint or an outside reader holding the lock for a moment. Hardening:
// no extensions, the defensive flag (no writable schema), `trusted_schema = OFF` (no functions with side effects run
// from a view or trigger stored in the file).
import { copyFileSync, lstatSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { MOOD_RANGE } from '../../content/mood.ts';
import type { CharacterId, MoodState } from '../../core/types.ts';
import { PACK_ID } from '../../shared/pack.ts';
import { MIGRATIONS } from './migrations/index.ts';
import type { StoragePersistence } from './persistence.ts';

/** `PRAGMA user_version` after the last migration; bump with a new migration and fixture (/db-migration). */
export const DB_VERSION = 1;
export const DB_FILE = 'pixmates.db';
/** The one backup slot: the last corrupt file, copied (overwriting the slot) before it is replaced. */
export const DB_BACKUP_FILE = `${DB_FILE}.bak`;
/** Sidecar files of the WAL journal: removed with a replaced database so they are not replayed into the new one. */
const SIDECARS = ['-wal', '-shm'] as const;
/** The sidecar that holds data (commits not yet checkpointed); backed up next to the main file as `.bak-wal`. */
const WAL = '-wal';
const BUSY_TIMEOUT_MS = 1_000;
/** Every connection: no extension loading, defensive flag on (Node 24.22.3's `node:sqlite` supports both). */
const CONNECTION = { timeout: BUSY_TIMEOUT_MS, allowExtension: false, defensive: true } as const;

export interface Db {
  /**
   * The stored mood of a character; undefined when there is none (or it cannot be read): a new character. Throws on
   * an id outside the schema (a caller bug) or after `close`.
   */
  loadMood(id: CharacterId): MoodState | undefined;
  /**
   * Upserts each mood exactly as given, in one transaction. Throws on a value outside the schema (a caller bug) or
   * after `close`; a disk error is logged once and shows in `persistence()`.
   */
  saveMoods(entries: readonly (readonly [CharacterId, MoodState])[]): void;
  /** `unavailable`: the file could not be opened or migrated, or a failed write could not be rolled back (final). */
  persistence(): StoragePersistence;
  /** Closes the file (checkpoints the WAL). Idempotent; call on quit after the last flush. */
  close(): void;
}

export interface DbOptions {
  /** Directory of `pixmates.db`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
}

const moodValue = z.number().min(MOOD_RANGE.min).max(MOOD_RANGE.max);
/** A mood as given to `saveMoods` and as read back (the SELECT aliases `updated_at`). */
const moodSchema = z.object({ mood: moodValue, affinity: moodValue, updatedAt: z.int() });
const idSchema = z.string().regex(PACK_ID);

/** Primary SQLite result codes (https://sqlite.org/rescode.html) named in logs; the extended code's low byte. */
const SQLITE_CODES = {
  SQLITE_ERROR: 1,
  SQLITE_BUSY: 5,
  SQLITE_READONLY: 8,
  SQLITE_IOERR: 10,
  SQLITE_CORRUPT: 11,
  SQLITE_FULL: 13,
  SQLITE_CANTOPEN: 14,
  SQLITE_CONSTRAINT: 19,
  SQLITE_NOTADB: 26,
} as const;
const CODE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(SQLITE_CODES).map(([name, code]) => [code, name]),
);
/** The codes that mean "this file is not a sound database": it is backed up and replaced. */
const CORRUPT_CODES: ReadonlySet<number> = new Set([SQLITE_CODES.SQLITE_CORRUPT, SQLITE_CODES.SQLITE_NOTADB]);

type Report = (why: string) => void;

type Inspected =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly why: string }
  | { readonly kind: 'known'; readonly version: number }
  | { readonly kind: 'newer'; readonly db: DatabaseSync; readonly version: number };

interface Connection {
  readonly db: DatabaseSync | undefined;
  readonly state: StoragePersistence;
}

const UNAVAILABLE: Connection = { db: undefined, state: 'unavailable' };

export function openDb({ dir, log }: DbOptions): Db {
  const report: Report = (why) => {
    log(`[db] ${DB_FILE} ${why}`);
  };
  const path = join(dir, DB_FILE);
  let { db, state } = connect(path, report);
  /** Prepared once per connection, on the first write. */
  let upsert: StatementSync | undefined;
  let closed = false;

  return {
    persistence: () => state,
    loadMood(id) {
      if (closed) throw new Error('[db] loadMood after close');
      const parsedId = idSchema.safeParse(id);
      if (!parsedId.success) throw new TypeError('[db] a character id outside the schema');
      if (db === undefined) return undefined;
      let row: unknown;
      try {
        row = db
          .prepare('SELECT mood, affinity, updated_at AS updatedAt FROM character_state WHERE character_id = ?')
          .get(parsedId.data);
      } catch (error) {
        report(`mood not read (${errorCode(error)}): a new-character mood is used`);
        return undefined;
      }
      if (row === undefined) return undefined;
      const parsed = moodSchema.safeParse(row);
      if (!parsed.success) {
        report('has an invalid character_state row: a new-character mood is used');
        return undefined;
      }
      return parsed.data;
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
          upsert ??= writer.prepare(
            `INSERT INTO character_state (character_id, mood, affinity, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (character_id) DO UPDATE
             SET mood = excluded.mood, affinity = excluded.affinity, updated_at = excluded.updated_at`,
          );
          for (const [id, { mood, affinity, updatedAt }] of rows) upsert.run(id, mood, affinity, updatedAt);
        });
        if (state === 'write-failed') report('saved again');
        state = 'persistent';
      } catch (error) {
        if (!writer.isOpen) {
          // `transaction` closed a connection it could not roll back; no retry this session (see CONTEXT).
          db = undefined;
          upsert = undefined;
          state = 'unavailable';
          report(`not saved (${errorCode(error)}) and not rolled back: closed, mood is not saved this session`);
          return;
        }
        if (state !== 'write-failed') report(`not saved (${errorCode(error)})`);
        state = 'write-failed';
      }
    },
    close() {
      closed = true;
      upsert = undefined;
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
    report(`cannot be opened (${errorCode(error)}): left as it is, mood is not saved this session`);
    return UNAVAILABLE;
  }
  switch (inspected.kind) {
    case 'newer':
      report(`is from a newer version (${String(inspected.version)} > ${String(DB_VERSION)}): opened read-only`);
      return { db: inspected.db, state: 'read-only' };
    case 'corrupt':
      report(`is corrupt (${inspected.why}): backing it up and starting a new database`);
      if (!backup(path, report) || !remove(path, ['', ...SIDECARS], report)) return UNAVAILABLE;
      return prepare(path, 0, report);
    case 'missing':
      // A `-wal` left without its main file belongs to no database: never let it meet the new one.
      if (!remove(path, SIDECARS, report)) return UNAVAILABLE;
      return prepare(path, 0, report);
    case 'known':
      return prepare(path, inspected.version, report);
  }
}

/** Opens the file read-write (creating it when missing), migrates it from `from` and sets the journal pragmas. */
function prepare(path: string, from: number, report: Report): Connection {
  let db: DatabaseSync | undefined;
  try {
    db = openFile(path, false);
    migrate(db, from);
    const mode = db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'];
    if (mode !== 'wal') {
      const shown = typeof mode === 'string' && /^[a-z]{1,16}$/u.test(mode) ? mode : 'unknown';
      report(`kept journal_mode ${shown} instead of WAL: commits are slower, nothing is lost`);
    }
    db.exec('PRAGMA synchronous = NORMAL');
    return { db, state: 'persistent' };
  } catch (error) {
    if (db?.isOpen === true) db.close();
    report(`cannot be prepared (${errorCode(error)}): left as it is, mood is not saved this session`);
    return UNAVAILABLE;
  }
}

/**
 * Reads the version of an existing file through a read-only connection (it never writes, checkpoints or removes
 * the `-wal`). A newer file keeps that connection; a known one is checked and the connection closed. Throws for a
 * file that cannot be opened for a reason other than corruption.
 */
function inspect(path: string): Inspected {
  if (lstatOrMissing(path) === undefined) return { kind: 'missing' };
  let db: DatabaseSync | undefined;
  try {
    db = openFile(path, true);
    const version = z.int().min(0).parse(db.prepare('PRAGMA user_version').get()?.['user_version']);
    // Never judged by this binary: a newer schema may be sound in ways this version cannot check.
    if (version > DB_VERSION) return { kind: 'newer', db, version };
    // Reads every page of a small file; its messages may quote structure, so only the verdict is kept.
    const check = db.prepare('PRAGMA quick_check(1)').all();
    db.close();
    if (check.length !== 1 || check[0]?.['quick_check'] !== 'ok') return { kind: 'corrupt', why: 'quick_check failed' };
    return { kind: 'known', version };
  } catch (error) {
    if (db?.isOpen === true) db.close();
    const primary = primaryCode(error);
    if (primary !== undefined && CORRUPT_CODES.has(primary)) return { kind: 'corrupt', why: errorCode(error) };
    throw error;
  }
}

function openFile(path: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(path, { ...CONNECTION, readOnly });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Copies the corrupt file to the backup slot, then its `-wal` (best effort; a stale backup `-wal` is dropped).
 * False when the main file was not copied: it must then stay, never removed without a backup.
 */
function backup(path: string, report: Report): boolean {
  const slot = join(dirname(path), DB_BACKUP_FILE);
  try {
    clearSlot(slot);
    copyFileSync(path, slot);
  } catch (error) {
    report(`not backed up (${errorCode(error)}): left as it is, mood is not saved this session`);
    return false;
  }
  try {
    clearSlot(`${slot}${WAL}`);
    rmSync(`${slot}${WAL}`, { force: true });
    copyFileSync(`${path}${WAL}`, `${slot}${WAL}`);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') report(`${WAL} not backed up (${errorCode(error)})`);
  }
  return true;
}

/** A backup slot that is not a regular file (a directory, a link) is removed so the copy cannot land through it. */
function clearSlot(slot: string): void {
  const stat = lstatOrMissing(slot);
  if (stat === undefined || stat.isFile()) return;
  // An empty directory only: a directory with content stays, and the copy onto it fails (no backup → no replace).
  if (stat.isDirectory()) rmdirSync(slot);
  else unlinkSync(slot);
}

/** Removes `path` + each suffix that exists; false (logged) when one stays. */
function remove(path: string, suffixes: readonly string[], report: Report): boolean {
  try {
    for (const suffix of suffixes) rmSync(`${path}${suffix}`, { force: true });
    return true;
  } catch (error) {
    report(`not removed (${errorCode(error)}): mood is not saved this session`);
    return false;
  }
}

function lstatOrMissing(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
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

/**
 * `node:sqlite` has no transaction helper (ADR 008): `fn` commits as a whole or rolls back, and the original error is
 * rethrown. A connection whose ROLLBACK fails is closed (SQLite rolls back on close) instead of staying inside the
 * transaction with the write lock; callers see that as `!db.isOpen`.
 */
function transaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        db.close();
      }
    }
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
  if (primary !== undefined) return CODE_NAMES.get(primary) ?? `SQLITE_${String(primary)}`;
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
