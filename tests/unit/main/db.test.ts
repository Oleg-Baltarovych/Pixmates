import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HANDOFF_BODY_MAX,
  HANDOFF_KEEP_DAYS,
  HANDOFF_QUEUE_MAX,
  HANDOFF_TITLE_MAX,
  HANDOFF_TTL_MS,
} from '../../../src/content/dev.ts';
import { NEW_CHARACTER_MOOD } from '../../../src/content/mood.ts';
import type { HandoffSource } from '../../../src/main/companion/mcp-tools.ts';
import { moodAt } from '../../../src/core/mood.ts';
import type { MoodState } from '../../../src/core/types.ts';
import {
  HISTORY_KEEP_DAYS,
  HISTORY_ROWS_MAX,
  MEMORY_FACTS,
  SAY_MAX,
  USER_MESSAGE_MAX,
} from '../../../src/content/ai.ts';
import type { TaintSource } from '../../../src/core/tools/policy.ts';
import {
  DB_BACKUP_FILE,
  DB_FILE,
  DB_VERSION,
  openDb,
  QUICK_CHECK_FULL_MAX_BYTES,
} from '../../../src/main/storage/db.ts';
import type { Db, NewFact, NewHandoff, NewMessage, UsageStep } from '../../../src/main/storage/db.ts';
import { MIGRATIONS } from '../../../src/main/storage/migrations/index.ts';
import type { Migration } from '../../../src/main/storage/migrations/index.ts';

/** A migration list injected into `db.ts` for one test (`undefined` = the real list). */
const injected = vi.hoisted(() => ({ migrations: undefined as readonly Migration[] | undefined }));
vi.mock('../../../src/main/storage/migrations/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/main/storage/migrations/index.ts')>();
  return {
    ...real,
    get MIGRATIONS() {
      return injected.migrations ?? real.MIGRATIONS;
    },
  };
});

const FIXTURES = join(import.meta.dirname, '../../fixtures/db');
/** Every committed fixture, oldest first; a new schema version adds one (/db-migration). */
const FIXTURE_VERSIONS = [0, 1, 2, 3] as const;
/** The v2 fixture's "now" (2025-11-30T00:00:00Z): every fixture row is younger than `HISTORY_KEEP_DAYS` then. */
const NOW = 1_764_460_800_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

let dir: string;
const opened: Db[] = [];
const file = (): string => join(dir, DB_FILE);
const backup = (): string => join(dir, DB_BACKUP_FILE);
const backupWal = (): string => `${backup()}-wal`;
const newLog = () => vi.fn<(message: string) => void>();
const open = (now = NOW) => {
  const log = newLog();
  const db = openDb({ dir, log, now });
  opened.push(db);
  return { db, log };
};
const SECRET = 'do-not-log-this-text';
const expectClean = (log: ReturnType<typeof newLog>): void => {
  for (const [message] of log.mock.calls) {
    expect(message).toMatch(/^\[db\] /u);
    expect(message.toLowerCase()).not.toContain(SECRET);
  }
};

/** A raw connection to the file, outside `db.ts`, to build or inspect a database. */
const raw = <T>(fn: (db: DatabaseSync) => T, path = file()): T => {
  const db = new DatabaseSync(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const fromFixture = (version: number): void => {
  const sql = readFileSync(join(FIXTURES, `v${String(version)}.sql`), 'utf8');
  raw((db) => {
    db.exec(sql);
  });
};
const userVersion = (db: DatabaseSync): unknown => db.prepare('PRAGMA user_version').get()?.['user_version'];
/**
 * Columns (name, type, not null, default, pk), foreign keys, indexes and strictness of each table, plus the CHECK
 * constraints as written: the shape a migration must produce.
 */
const schemaOf = (db: DatabaseSync): unknown =>
  db
    .prepare(
      "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((table) => {
      const name = String(table['name']);
      return {
        table: name,
        strict: table['strict'],
        columns: db
          .prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid')
          .all(name),
        foreignKeys: db
          .prepare('SELECT "from", "table", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq')
          .all(name),
        indexes: db
          .prepare(
            `SELECT il.name, il."unique", (SELECT group_concat(ii.name) FROM pragma_index_info(il.name) AS ii) AS cols
             FROM pragma_index_list(?) AS il ORDER BY il.name`,
          )
          .all(name),
        checks: [
          ...String(
            db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)?.['sql'] ?? '',
          ).matchAll(/CHECK \(([^)]*\))\)/gu),
        ].map((match) => match[1]),
      };
    });
const hash = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
/** Damages the second page of a rollback-journal file so `quick_check` fails while the header still reads. */
const damagePages = (): Buffer => {
  raw((db) => {
    db.exec('CREATE TABLE filler (x TEXT); CREATE INDEX filler_x ON filler (x);');
    const insert = db.prepare('INSERT INTO filler VALUES (?)');
    // One transaction: 400 autocommits fsync 400 times and time out on the slow disks of Windows CI runners.
    db.exec('BEGIN');
    for (let i = 0; i < 400; i += 1) insert.run(`${SECRET}-${String(i)}`);
    db.exec('COMMIT');
    db.exec('PRAGMA journal_mode = DELETE');
  });
  const bytes = readFileSync(file());
  const page = bytes.readUInt16BE(16);
  bytes.fill(0x41, page * 2, page * 2 + 3000);
  writeFileSync(file(), bytes);
  return bytes;
};
/**
 * Leaves `pixmates.db` in WAL mode with its last commits only in `-wal`, as a crash does: a child process writes
 * without checkpointing and kills itself before closing.
 */
const crashInWal = (sql: string): void => {
  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    `const db = new DatabaseSync(${JSON.stringify(file())});`,
    "db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');",
    `db.exec(${JSON.stringify(sql)});`,
    "process.kill(process.pid, 'SIGKILL');",
  ].join('\n');
  spawnSync(process.execPath, ['-e', script], { stdio: 'ignore' });
  expect(existsSync(`${file()}-wal`)).toBe(true);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-db-'));
});
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  injected.migrations = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (existsSync(backup())) chmodSync(backup(), 0o666);
  rmSync(dir, { recursive: true, force: true });
});

describe('schema version', () => {
  it('is the last migration, numbered 1..N without gaps', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(DB_VERSION).toBe(MIGRATIONS.at(-1)?.version);
  });

  it('has a committed fixture for every version up to the current one', () => {
    expect(FIXTURE_VERSIONS.at(-1)).toBe(DB_VERSION);
  });
});

describe('first run', () => {
  it('no file → created at the current version in WAL mode, persistent, no log, no backup', () => {
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    db.close();
    raw((check) => {
      expect(userVersion(check)).toBe(DB_VERSION);
      expect(check.prepare('PRAGMA journal_mode').get()?.['journal_mode']).toBe('wal');
    });
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(backup())).toBe(false);
  });

  it('no file but stale -wal/-shm → they are dropped: a fresh empty database, no resurrected rows', () => {
    crashInWal("CREATE TABLE character_state (character_id TEXT); INSERT INTO character_state VALUES ('ghost');");
    rmSync(file());
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    db.close();
    expect(raw((check) => check.prepare('SELECT count(*) AS n FROM character_state').get())).toEqual({ n: 0 });
    expect(log).not.toHaveBeenCalled();
  });

  it('a journal mode other than WAL is logged once and the database still works', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the original, called with .call(this) below
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      // The pragma that switches the mode only reads it: the file stays in its rollback-journal mode.
      return prepare.call(this, /journal_mode\s*=\s*WAL/iu.test(sql) ? 'PRAGMA journal_mode' : sql);
    });
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    db.saveMoods([['pixmates.maid', { mood: 51, affinity: 0, updatedAt: 1 }]]);
    expect(db.loadMood('pixmates.maid')).toEqual({ mood: 51, affinity: 0, updatedAt: 1 });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('journal_mode');
    expectClean(log);
  });
});

describe('migrations from every fixture', () => {
  const latestSchema = (): unknown => {
    const latest = join(dir, 'latest.db');
    raw((db) => {
      db.exec(readFileSync(join(FIXTURES, `v${String(DB_VERSION)}.sql`), 'utf8'));
    }, latest);
    return raw(schemaOf, latest);
  };

  it.each(FIXTURE_VERSIONS)('v%i → the current version: schema equals the latest fixture', (version) => {
    fromFixture(version);
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    db.close();
    const migrated = raw((check) => ({ version: userVersion(check), schema: schemaOf(check) }));
    expect(migrated).toEqual({ version: DB_VERSION, schema: latestSchema() });
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(backup())).toBe(false);
  });

  it('v1 rows read back unrounded: fractional REAL mood/affinity, INTEGER updated_at', () => {
    fromFixture(1);
    const { db } = open();
    expect(db.loadMood('pixmates.maid')).toEqual({
      mood: 61.833333333333336,
      affinity: 2.718281828459045,
      updatedAt: 1764374400123,
    });
    expect(db.loadMood('pixmates.goth')).toEqual({ mood: 50, affinity: 0, updatedAt: 1764288000000 });
    expect(db.loadMood('pixmates.vampire')).toEqual({
      mood: 99.99999999999999,
      affinity: 0.1,
      updatedAt: 1764201600001,
    });
    expect(db.loadMood('pixmates.nobody')).toBeUndefined();
  });

  it('a migration that fails rolls back: the version and the tables stay as they were', () => {
    // A table in the way of migration 001 (no IF NOT EXISTS would hide a different shape).
    raw((db) => {
      db.exec('CREATE TABLE character_state (character_id TEXT PRIMARY KEY, other TEXT)');
    });
    const before = raw(schemaOf);
    const { db, log } = open();
    expect(db.persistence()).toBe('unavailable');
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
    // Usage that cannot be read is not «nothing used» (the budget fails closed, M2-16 review).
    expect(db.loadUsage(20_500, 20_500)).toBeUndefined();
    db.close();
    expect(raw((check) => ({ version: userVersion(check), schema: schemaOf(check) }))).toEqual({
      version: 0,
      schema: before,
    });
  });
});

describe('migration atomicity', () => {
  it('statement 1 succeeds, statement 2 fails → the first table is absent and user_version unchanged', () => {
    injected.migrations = [{ version: 1, sql: 'CREATE TABLE first (x TEXT); INSERT INTO missing VALUES (1);' }];
    const { db, log } = open();
    expect(db.persistence()).toBe('unavailable');
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
    db.close();
    expect(raw((check) => ({ version: userVersion(check), schema: schemaOf(check) }))).toEqual({
      version: 0,
      schema: [],
    });
  });
});

describe('mood round-trip', () => {
  const maid: MoodState = { mood: 73.14159265358979, affinity: 12.345678901234567, updatedAt: 1764374400123 };

  it('saves mood, affinity and updated_at exactly as given and reads them back after a reopen', () => {
    const first = open().db;
    first.saveMoods([['pixmates.maid', maid]]);
    first.close();
    expect(open().db.loadMood('pixmates.maid')).toEqual(maid);
    raw((check) => {
      expect(
        check
          .prepare(
            'SELECT mood, typeof(mood) AS m, affinity, typeof(affinity) AS a, updated_at, typeof(updated_at) AS u FROM character_state',
          )
          .get(),
      ).toEqual({
        mood: maid.mood,
        m: 'real',
        affinity: maid.affinity,
        a: 'real',
        updated_at: maid.updatedAt,
        u: 'integer',
      });
    });
  });

  it('a whole-number mood is stored as REAL and an upsert replaces the row', () => {
    const { db } = open();
    db.saveMoods([['pixmates.maid', maid]]);
    db.saveMoods([
      ['pixmates.maid', { mood: 50, affinity: 0, updatedAt: 1 }],
      ['pixmates.goth', maid],
    ]);
    expect(db.loadMood('pixmates.maid')).toEqual({ mood: 50, affinity: 0, updatedAt: 1 });
    expect(db.loadMood('pixmates.goth')).toEqual(maid);
    db.close();
    raw((check) => {
      expect(check.prepare('SELECT count(*) AS n, typeof(mood) AS m FROM character_state').get()).toEqual({
        n: 2,
        m: 'real',
      });
    });
  });

  it('a flush N hours after the last gain keeps updated_at = the core stamp: moodAt is unchanged', () => {
    const flushAt = maid.updatedAt + 5 * HOUR_MS;
    vi.useFakeTimers({ now: flushAt });
    const first = open().db;
    first.saveMoods([['pixmates.maid', maid]]);
    first.close();
    const loaded = open().db.loadMood('pixmates.maid');
    expect(loaded?.updatedAt).toBe(maid.updatedAt);
    const later = flushAt + 3 * HOUR_MS;
    expect(loaded && moodAt(loaded, later)).toBe(moodAt(maid, later));
  });

  it('rejects a value the schema cannot hold (a caller bug) and writes nothing', () => {
    const { db } = open();
    for (const bad of [
      { ...maid, mood: Number.NaN },
      { ...maid, affinity: Number.POSITIVE_INFINITY },
      { ...maid, mood: 100.5 },
      { ...maid, affinity: -1 },
      { ...maid, updatedAt: 1.5 },
    ]) {
      expect(() => {
        db.saveMoods([
          ['pixmates.goth', maid],
          ['pixmates.maid', bad],
        ]);
      }).toThrow(TypeError);
    }
    expect(() => {
      db.saveMoods([['Not A Pack Id', maid]]);
    }).toThrow(TypeError);
    expect(db.loadMood('pixmates.goth')).toBeUndefined();
    expect(db.persistence()).toBe('persistent');
  });

  it('a stored row outside the mood range reads as missing, logged without its values', () => {
    open().db.close();
    raw((db) => {
      db.prepare('INSERT INTO character_state VALUES (?, ?, ?, ?)').run('pixmates.maid', 1e300, 0, 1);
    });
    const { db, log } = open();
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toContain('1e+300');
    expectClean(log);
  });

  it('a write that fails is reported once, shows as write-failed and recovers on the next good write', () => {
    const { db, log } = open();
    raw((other) => {
      other.exec('DROP TABLE character_state');
    });
    db.saveMoods([['pixmates.maid', maid]]);
    db.saveMoods([['pixmates.maid', maid]]);
    expect(db.persistence()).toBe('write-failed');
    expect(log).toHaveBeenCalledOnce();
    raw((other) => {
      other.exec(MIGRATIONS[0]?.sql ?? '');
    });
    db.saveMoods([['pixmates.maid', maid]]);
    expect(db.persistence()).toBe('persistent');
    expect(db.loadMood('pixmates.maid')).toEqual(maid);
    expect(log).toHaveBeenCalledTimes(2);
    expectClean(log);
  });

  it('a write whose ROLLBACK fails closes the connection: unavailable, the file not left locked', () => {
    const { db, log } = open();
    db.saveMoods([['pixmates.goth', maid]]);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the original, called with .call(this) below
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'ROLLBACK') throw new Error('injected rollback failure');
      exec.call(this, sql);
    });
    raw((other) => {
      other.exec('DROP TABLE character_state');
    });
    expect(() => {
      db.saveMoods([['pixmates.maid', maid]]);
    }).not.toThrow();
    expect(db.persistence()).toBe('unavailable');
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toContain('injected');
    expectClean(log);
    db.saveMoods([['pixmates.maid', maid]]);
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    // Another writer gets the lock at once (no busy timeout here): nothing holds a transaction open.
    raw((other) => {
      other.exec('BEGIN IMMEDIATE; COMMIT;');
    });
  });

  it('close is idempotent; a read or write after close is a caller bug', () => {
    const { db } = open();
    db.close();
    db.close();
    expect(() => {
      db.saveMoods([['pixmates.maid', maid]]);
    }).toThrow();
    expect(() => db.loadMood('pixmates.maid')).toThrow();
  });

  it('loadMood rejects an id outside the pack-id schema (a caller bug) with a TypeError', () => {
    const { db, log } = open();
    expect(() => db.loadMood('Not A Pack Id')).toThrow(TypeError);
    expect(log).not.toHaveBeenCalled();
  });

  it('the core default mood round-trips too', () => {
    const { db } = open();
    const fresh: MoodState = { ...NEW_CHARACTER_MOOD, updatedAt: 0 };
    db.saveMoods([['pixmates.maid', fresh]]);
    expect(db.loadMood('pixmates.maid')).toEqual(fresh);
  });
});

describe('a database from a newer version', () => {
  const makeNewer = (): string => {
    fromFixture(1);
    raw((db) => {
      db.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}; CREATE TABLE future (x TEXT);`);
    });
    return hash(file());
  };

  it('is opened read-only: known rows read, writes skipped, the file and version untouched, no backup', () => {
    const before = makeNewer();
    const { db, log } = open();
    expect(db.persistence()).toBe('read-only');
    expect(db.loadMood('pixmates.goth')).toEqual({ mood: 50, affinity: 0, updatedAt: 1764288000000 });
    db.saveMoods([['pixmates.goth', { mood: 70, affinity: 1, updatedAt: 2 }]]);
    expect(db.loadMood('pixmates.goth')).toEqual({ mood: 50, affinity: 0, updatedAt: 1764288000000 });
    db.close();
    expect(hash(file())).toBe(before);
    expect(raw(userVersion)).toBe(DB_VERSION + 1);
    expect(existsSync(backup())).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('newer version');
    expectClean(log);
  });

  it('in WAL mode with a live -wal (a crash) → never opened read-write: main and -wal byte-identical', () => {
    crashInWal(
      `${readFileSync(join(FIXTURES, 'v1.sql'), 'utf8')}
       PRAGMA user_version = ${String(DB_VERSION + 1)}; CREATE TABLE future (x TEXT);`,
    );
    const before = { main: hash(file()), wal: hash(`${file()}-wal`) };
    const { db, log } = open();
    expect(db.persistence()).toBe('read-only');
    expect(db.loadMood('pixmates.goth')).toEqual({ mood: 50, affinity: 0, updatedAt: 1764288000000 });
    db.close();
    // `-shm` is SQLite's rebuildable index of the WAL (a reader may rewrite it); the data is main + `-wal`.
    expect({ main: hash(file()), wal: hash(`${file()}-wal`) }).toEqual(before);
    expect(existsSync(`${file()}-shm`)).toBe(true);
    expect(existsSync(backup())).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('that this binary would call damaged (quick_check) → still never replaced, no backup', () => {
    fromFixture(1);
    raw((db) => {
      db.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const bytes = damagePages();
    const { db, log } = open();
    expect(db.persistence()).toBe('read-only');
    db.close();
    expect(readFileSync(file())).toEqual(bytes);
    expect(existsSync(backup())).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('newer version');
    expectClean(log);
  });

  it('whose table changed shape reads as no rows, still never written', () => {
    raw((db) => {
      db.exec(
        `PRAGMA user_version = ${String(DB_VERSION + 1)}; CREATE TABLE character_state (character_id TEXT PRIMARY KEY);`,
      );
    });
    const before = hash(file());
    const { db, log } = open();
    expect(db.persistence()).toBe('read-only');
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    db.close();
    expect(hash(file())).toBe(before);
    expectClean(log);
  });
});

describe('a corrupt database', () => {
  const garbage = `${SECRET} — not a database. `.repeat(400);

  it('not a database → copied with its -wal to the one backup slot (overwritten), then recreated', () => {
    writeFileSync(file(), garbage);
    writeFileSync(`${file()}-wal`, 'stale wal');
    writeFileSync(backup(), 'an older backup');
    writeFileSync(backupWal(), 'an older backup wal');
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(readFileSync(backup(), 'utf8')).toBe(garbage);
    expect(readFileSync(backupWal(), 'utf8')).toBe('stale wal');
    db.saveMoods([['pixmates.maid', { mood: 55.5, affinity: 1.25, updatedAt: 3 }]]);
    db.close();
    expect(raw(userVersion)).toBe(DB_VERSION);
    expect(open().db.loadMood('pixmates.maid')).toEqual({ mood: 55.5, affinity: 1.25, updatedAt: 3 });
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('damaged pages (quick_check fails) → backed up (a stale backup -wal dropped) and recreated', () => {
    fromFixture(1);
    const bytes = damagePages();
    writeFileSync(backupWal(), 'an older backup wal');
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(readFileSync(backup())).toEqual(bytes);
    expect(existsSync(backupWal())).toBe(false);
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a backup slot that is not a regular file (an empty directory) is cleared and backed up into', () => {
    writeFileSync(file(), garbage);
    mkdirSync(backup());
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(readFileSync(backup(), 'utf8')).toBe(garbage);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a backup that cannot be written → unavailable, the corrupt file and its -wal left as they are', () => {
    writeFileSync(file(), garbage);
    writeFileSync(`${file()}-wal`, 'stale wal');
    writeFileSync(backup(), 'an older backup');
    chmodSync(backup(), 0o444);
    const { db, log } = open();
    expect(db.persistence()).toBe('unavailable');
    expect(readFileSync(file(), 'utf8')).toBe(garbage);
    expect(readFileSync(`${file()}-wal`, 'utf8')).toBe('stale wal');
    expect(readFileSync(backup(), 'utf8')).toBe('an older backup');
    expect(log).toHaveBeenCalledTimes(2);
    expectClean(log);
  });
});

describe('an unopenable database (not corrupt)', () => {
  it('a directory in its place → unavailable, nothing backed up or removed, reads empty, writes skipped', () => {
    mkdirSync(file());
    const { db, log } = open();
    expect(db.persistence()).toBe('unavailable');
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    db.saveMoods([['pixmates.maid', { mood: 60, affinity: 0, updatedAt: 1 }]]);
    expect(existsSync(backup())).toBe(false);
    expect(existsSync(file())).toBe(true);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('another connection holding an exclusive lock → unavailable, no backup, nothing removed or changed', () => {
    fromFixture(1);
    const before = hash(file());
    const holder = new DatabaseSync(file());
    try {
      holder.exec("BEGIN EXCLUSIVE; DELETE FROM character_state WHERE character_id = 'pixmates.goth';");
      const { db, log } = open();
      expect(db.persistence()).toBe('unavailable');
      expect(db.loadMood('pixmates.goth')).toBeUndefined();
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0]?.[0]).toContain('SQLITE_BUSY');
      expectClean(log);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    expect(hash(file())).toBe(before);
    expect(existsSync(backup())).toBe(false);
  });
});

/** A clean user message (the builder of the history tests). */
const user = (conversationId: number, text: string, createdAt = NOW): NewMessage => ({
  conversationId,
  role: 'user',
  text,
  emotion: null,
  createdAt,
  inputTokens: null,
  outputTokens: null,
  taint: [],
});

describe('chat history (migration 002)', () => {
  it('v2 fixture: messages read back oldest first with their taint; an unreadable taint reads as external', () => {
    fromFixture(2);
    const { db, log } = open();
    expect(db.loadMessages(1, 10)).toEqual([
      { id: 1, ...user(1, 'What is slow?', 1764374400000) },
      {
        id: 2,
        conversationId: 1,
        role: 'assistant',
        text: 'The browser uses most of the CPU.',
        emotion: 'happy',
        createdAt: 1764374405000,
        inputTokens: 2100,
        outputTokens: 180,
        taint: [],
      },
    ]);
    expect(db.loadMessages(2, 10).map((m) => m.taint)).toEqual([[{ kind: 'external' }], [{ kind: 'external' }]]);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('taint');
    expectClean(log);
  });

  it('a taint of the wrong shape (valid JSON) reads as external, never as clean', () => {
    const { db } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    db.addMessage(user(id, 'hi'));
    for (const bad of ['[{"kind":"weird"}]', '{}', 'null', '[{"kind":"history"}]', '"[]"']) {
      raw((other) => {
        other.prepare('UPDATE messages SET taint = ?').run(bad);
      });
      expect(db.loadMessages(id, 10)[0]?.taint).toEqual([{ kind: 'external' }]);
    }
  });

  it('a row outside the schema is skipped and logged without its text; the rest still read', () => {
    const { db, log } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    db.addMessage(user(id, 'kept'));
    raw((other) => {
      other
        .prepare('INSERT INTO messages (conversation_id, role, text, emotion, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'assistant', SECRET, '', NOW);
    });
    expect(db.loadMessages(id, 10).map((m) => m.text)).toEqual(['kept']);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('round trip: a conversation, a user text and an assistant say with its taint, emotion and tokens', () => {
    const { db } = open();
    const id = db.startConversation('pixmates.goth', NOW);
    expect(id).toBeTypeOf('number');
    const conversationId = id ?? -1;
    const answer: NewMessage = {
      conversationId,
      role: 'assistant',
      text: 'Close a few tabs.',
      emotion: 'smug',
      createdAt: NOW + 5,
      inputTokens: 1234,
      outputTokens: 56,
      taint: [{ kind: 'external' }, { kind: 'history', serverId: '6f1c2a40-0000-4000-8000-000000000001' }],
    };
    const first = db.addMessage(user(conversationId, 'What is slow?', NOW + 1));
    const second = db.addMessage(answer);
    if (!first.ok || !second.ok) throw new Error('both messages must be stored');
    db.close();
    const again = open().db;
    expect(again.loadMessages(conversationId, 10)).toEqual([
      { id: first.id, ...user(conversationId, 'What is slow?', NOW + 1) },
      { id: second.id, ...answer },
    ]);
  });

  it('loadMessages returns the newest `limit` messages of that conversation only, oldest first', () => {
    const { db } = open();
    const a = db.startConversation('pixmates.maid', NOW) ?? -1;
    const b = db.startConversation('pixmates.maid', NOW) ?? -1;
    for (const text of ['1', '2', '3', '4']) db.addMessage(user(a, text));
    db.addMessage(user(b, 'other'));
    expect(db.loadMessages(a, 2).map((m) => m.text)).toEqual(['3', '4']);
    expect(db.loadMessages(b, 10).map((m) => m.text)).toEqual(['other']);
    expect(db.loadMessages(a, 0)).toEqual([]);
  });

  it('addMessage to a conversation that does not exist → no-conversation, nothing logged, still persistent', () => {
    const { db, log } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    expect(db.addMessage(user(id + 1, 'lost'))).toEqual({ ok: false, code: 'no-conversation' });
    expect(db.persistence()).toBe('persistent');
    expect(log).not.toHaveBeenCalled();
    expect(db.addMessage(user(id, 'kept')).ok).toBe(true);
  });

  it('addMessage always writes the taint itself: the column default is never relied on', () => {
    // The committed migration's DEFAULT '[]' would read as clean; here the default is "external", so an INSERT that
    // left the column out would read back as tainted.
    injected.migrations = MIGRATIONS.map((m) => ({
      ...m,
      sql: m.sql.replace(`taint TEXT NOT NULL DEFAULT '[]'`, `taint TEXT NOT NULL DEFAULT '[{"kind":"external"}]'`),
    }));
    const { db } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    db.addMessage(user(id, 'clean'));
    expect(db.loadMessages(id, 10).map((m) => m.taint)).toEqual([[]]);
    expect(raw((other) => other.prepare('SELECT taint FROM messages').get()?.['taint'])).toBe('[]');
  });

  it('loadMessages: a limit or conversation id outside the schema is a caller bug', () => {
    const { db } = open();
    for (const [conversationId, limit] of [
      [1, -1],
      [1, 1.5],
      [1, HISTORY_ROWS_MAX + 1],
      [1, Number.NaN],
      [0, 10],
      [1.5, 10],
      [-1, 10],
    ] as const) {
      expect(() => db.loadMessages(conversationId, limit)).toThrow(TypeError);
    }
    expect(db.loadMessages(1, HISTORY_ROWS_MAX)).toEqual([]);
  });

  it('a stored text over its role cap is skipped on read like an invalid row (assistant: SAY_MAX, user: USER_MESSAGE_MAX)', () => {
    const { db, log } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    const between = SAY_MAX + 1;
    expect(between).toBeLessThanOrEqual(USER_MESSAGE_MAX);
    raw((other) => {
      const insert = other.prepare(
        'INSERT INTO messages (conversation_id, role, text, emotion, created_at, taint) VALUES (?, ?, ?, NULL, ?, ?)',
      );
      insert.run(id, 'user', 'u'.repeat(between), NOW, '[]');
      insert.run(id, 'assistant', SECRET.padEnd(between, 'a'), NOW, '[]');
      insert.run(id, 'user', SECRET.padEnd(USER_MESSAGE_MAX + 1, 'u'), NOW, '[]');
    });
    expect(db.loadMessages(id, 10).map((m) => m.text.length)).toEqual([between]);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('rejects a message outside the schema (a caller bug) and writes nothing', () => {
    const { db } = open();
    const id = db.startConversation('pixmates.maid', NOW) ?? -1;
    for (const bad of [
      { ...user(id, 'x'), text: 'x'.repeat(USER_MESSAGE_MAX + 1) },
      { ...user(id, 'x'), role: 'assistant' as const, text: 'x'.repeat(SAY_MAX + 1) },
      { ...user(id, 'x'), role: 'tool' as unknown as 'user' },
      { ...user(id, 'x'), taint: [{ kind: 'weird' }] as unknown as TaintSource[] },
      { ...user(id, 'x'), createdAt: 1.5 },
      { ...user(id, 'x'), inputTokens: -1 },
    ]) {
      expect(() => db.addMessage(bad)).toThrow(TypeError);
    }
    expect(() => db.startConversation('Not A Pack Id', NOW)).toThrow(TypeError);
    expect(db.loadMessages(id, 10)).toEqual([]);
  });

  it('a read-only (newer) database stores nothing: start and add return undefined', () => {
    fromFixture(2);
    raw((other) => {
      other.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const before = hash(file());
    const { db } = open();
    expect(db.persistence()).toBe('read-only');
    expect(db.startConversation('pixmates.maid', NOW)).toBeUndefined();
    expect(db.addMessage(user(1, 'hi'))).toEqual({ ok: false, code: 'not-stored' });
    expect(db.loadMessages(1, 10)).toHaveLength(2);
    db.close();
    expect(hash(file())).toBe(before);
  });
});

/** A model fact from a conversation (the builder of the memory tests). */
const fact = (text: string, conversationId: number | null, createdAt = NOW): NewFact => ({
  text,
  source: 'model',
  conversationId,
  createdAt,
});

describe('memory facts (migration 002)', () => {
  it('v2 fixture: facts read back newest first with their source and conversation', () => {
    fromFixture(2);
    const { db } = open();
    expect(db.loadMemoryFacts(10)).toEqual([
      {
        id: 2,
        text: 'Works in TypeScript.',
        source: 'user',
        conversationId: null,
        createdAt: 1764300000000,
        updatedAt: 1764300000000,
      },
      {
        id: 1,
        text: 'Prefers short answers.',
        source: 'model',
        conversationId: 1,
        createdAt: 1764374405000,
        updatedAt: 1764374405000,
      },
    ]);
  });

  it('round trip: a model fact keeps its conversation; delete removes it once', () => {
    const { db } = open();
    const conversationId = db.startConversation('pixmates.maid', NOW) ?? -1;
    const saved = db.addMemoryFact(fact('Likes green tea.', conversationId));
    if (!saved.ok) throw new Error('the fact must be stored');
    db.close();
    const again = open().db;
    expect(again.loadMemoryFacts(10)).toEqual([
      { id: saved.id, text: 'Likes green tea.', source: 'model', conversationId, createdAt: NOW, updatedAt: NOW },
    ]);
    expect(again.deleteMemoryFact(saved.id)).toBe(true);
    expect(again.deleteMemoryFact(saved.id)).toBe(false);
    expect(again.loadMemoryFacts(10)).toEqual([]);
  });

  it('a fact may have no conversation (typed in settings); an unknown conversation → no-conversation', () => {
    const { db, log } = open();
    expect(db.addMemoryFact({ ...fact('Typed by hand.', null), source: 'user' }).ok).toBe(true);
    expect(db.addMemoryFact(fact('Lost.', 99))).toEqual({ ok: false, code: 'no-conversation' });
    expect(db.loadMemoryFacts(10).map((f) => f.text)).toEqual(['Typed by hand.']);
    expect(log).not.toHaveBeenCalled();
  });

  it('loadMemoryFacts returns the newest `limit` facts', () => {
    const { db } = open();
    for (const text of ['1', '2', '3']) db.addMemoryFact(fact(text, null));
    expect(db.loadMemoryFacts(2).map((f) => f.text)).toEqual(['3', '2']);
    expect(db.loadMemoryFacts(0)).toEqual([]);
  });

  it(`a full memory (MEMORY_FACTS.storedMax) refuses another fact until one is deleted`, () => {
    const { db } = open();
    const ids: number[] = [];
    for (let i = 0; i < MEMORY_FACTS.storedMax; i += 1) {
      const saved = db.addMemoryFact(fact(`fact ${String(i)}`, null));
      if (saved.ok) ids.push(saved.id);
    }
    expect(ids).toHaveLength(MEMORY_FACTS.storedMax);
    expect(db.addMemoryFact(fact('one more', null))).toEqual({ ok: false, code: 'full' });
    db.deleteMemoryFact(ids[0] ?? -1);
    expect(db.addMemoryFact(fact('one more', null)).ok).toBe(true);
  });

  it('the text cap applies on write (a caller bug) and on read (an over-cap row is skipped and logged without text)', () => {
    const { db, log } = open();
    for (const bad of [
      fact('x'.repeat(MEMORY_FACTS.textMax + 1), null),
      fact('', null),
      { ...fact('x', null), source: 'tool' as unknown as 'model' },
      { ...fact('x', null), createdAt: 1.5 },
      { ...fact('x', null), conversationId: 0 },
    ]) {
      expect(() => db.addMemoryFact(bad)).toThrow(TypeError);
    }
    expect(db.addMemoryFact(fact('x'.repeat(MEMORY_FACTS.textMax), null)).ok).toBe(true);
    raw((other) => {
      other
        .prepare('INSERT INTO memory_facts (text, created_at, updated_at, source) VALUES (?, ?, ?, ?)')
        .run(SECRET.padEnd(MEMORY_FACTS.textMax + 1, 'f'), NOW, NOW, 'model');
    });
    expect(db.loadMemoryFacts(10).map((f) => f.text.length)).toEqual([MEMORY_FACTS.textMax]);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a fact matching a stored one (trim, case, spaces) is a duplicate', () => {
    const { db } = open();
    expect(db.addMemoryFact({ ...fact('Likes  Green tea', null), source: 'user' }).ok).toBe(true);
    expect(db.addMemoryFact(fact('  likes green\tTEA ', null))).toEqual({ ok: false, code: 'duplicate' });
    expect(db.addMemoryFact(fact('Likes green tea a lot', null)).ok).toBe(true);
    expect(db.loadMemoryFacts(10)).toHaveLength(2);
  });

  it('the text is cleaned on write: NFC and invisible characters stripped; nothing left → a caller bug', () => {
    const { db } = open();
    expect(db.addMemoryFact(fact('café​ ok‮', null)).ok).toBe(true);
    expect(db.loadMemoryFacts(1).map((f) => f.text)).toEqual(['café ok']);
    expect(() => db.addMemoryFact(fact('​⁠', null))).toThrow(TypeError);
  });

  it('a guarded delete removes only the unedited model fact written at createdAt (id reuse is safe)', () => {
    const { db } = open();
    const model = db.addMemoryFact(fact('Likes tea.', null, NOW));
    if (!model.ok) throw new Error('the fact must be stored');
    // Deleted in settings, then the same id is reused (INTEGER PRIMARY KEY without AUTOINCREMENT).
    expect(db.deleteMemoryFact(model.id)).toBe(true);
    const user = db.addMemoryFact({ ...fact('Typed by hand.', null, NOW), source: 'user' });
    const later = db.addMemoryFact(fact('Likes coffee.', null, NOW + 1));
    if (!user.ok || !later.ok) throw new Error('the facts must be stored');
    expect(user.id).toBe(model.id);
    expect(db.deleteMemoryFact(user.id, { source: 'model', createdAt: NOW })).toBe(false);
    expect(db.deleteMemoryFact(later.id, { source: 'model', createdAt: NOW })).toBe(false);
    // An edited model fact (updated_at moved on) is the user's now.
    raw((other) => {
      other.prepare('UPDATE memory_facts SET updated_at = ? WHERE id = ?').run(NOW + 5, later.id);
    });
    expect(db.deleteMemoryFact(later.id, { source: 'model', createdAt: NOW + 1 })).toBe(false);
    expect(db.loadMemoryFacts(10).map((f) => f.text)).toEqual(['Likes coffee.', 'Typed by hand.']);
    const fresh = db.addMemoryFact(fact('Likes green tea.', null, NOW + 2));
    if (!fresh.ok) throw new Error('the fact must be stored');
    expect(db.deleteMemoryFact(fresh.id, { source: 'model', createdAt: NOW + 2 })).toBe(true);
  });

  it('loadMemoryFacts / deleteMemoryFact: a limit or id outside the schema is a caller bug', () => {
    const { db } = open();
    for (const limit of [-1, 1.5, MEMORY_FACTS.storedMax + 1, Number.NaN]) {
      expect(() => db.loadMemoryFacts(limit)).toThrow(TypeError);
    }
    for (const id of [0, -1, 1.5]) expect(() => db.deleteMemoryFact(id)).toThrow(TypeError);
  });

  it('clearMemoryFacts deletes every row in one statement, an over-cap or invalid row included (M2-17 review)', () => {
    const { db } = open();
    for (const text of ['one', 'two']) db.addMemoryFact(fact(text, null));
    raw((other) => {
      other
        .prepare('INSERT INTO memory_facts (text, created_at, updated_at, source) VALUES (?, ?, ?, ?)')
        .run('x'.repeat(MEMORY_FACTS.textMax + 1), NOW, NOW, 'model');
      other
        .prepare('INSERT INTO memory_facts (text, created_at, updated_at, source) VALUES (?, ?, ?, ?)')
        .run('stamp before 1970', -5, -5, 'user');
    });
    expect(db.loadMemoryFacts(10)).toHaveLength(2);
    expect(db.clearMemoryFacts()).toBe(4);
    let left = -1;
    raw((other) => {
      left = Number(other.prepare('SELECT COUNT(*) AS n FROM memory_facts').get()?.['n']);
    });
    expect(left).toBe(0);
    expect(db.clearMemoryFacts()).toBe(0);
  });

  it('clearMemoryFacts on a database it cannot write → undefined (read-only or unavailable)', () => {
    fromFixture(2);
    raw((other) => {
      other.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const readOnly = open().db;
    expect(readOnly.clearMemoryFacts()).toBeUndefined();
    expect(readOnly.loadMemoryFacts(10)).toHaveLength(2);
    readOnly.close();
    rmSync(file(), { force: true });
    mkdirSync(file());
    expect(open().db.clearMemoryFacts()).toBeUndefined();
  });

  it('a read-only (newer) database stores and deletes nothing', () => {
    fromFixture(2);
    raw((other) => {
      other.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const { db } = open();
    expect(db.addMemoryFact(fact('x', null))).toEqual({ ok: false, code: 'not-stored' });
    expect(db.deleteMemoryFact(1)).toBe(false);
    expect(db.updateMemoryFact(1, 'y', NOW)).toEqual({ ok: false, code: 'not-stored' });
    expect(db.loadMemoryFacts(10)).toHaveLength(2);
  });
});

describe('memory fact edit (M2-23)', () => {
  it('replaces the text, makes the fact the user own and stamps updatedAt; createdAt and conversation stay', () => {
    const { db } = open();
    const id = db.startConversation('pixmates.maid', NOW);
    const saved = db.addMemoryFact(fact('Likes tea.', id ?? null));
    if (!saved.ok) throw new Error('the fact must be stored');
    expect(db.updateMemoryFact(saved.id, '  Likes green tea.​ ', NOW + 9)).toEqual({ ok: true });
    expect(db.loadMemoryFacts(10)).toEqual([
      {
        id: saved.id,
        text: 'Likes green tea.',
        source: 'user',
        conversationId: id,
        createdAt: NOW,
        updatedAt: NOW + 9,
      },
    ]);
  });

  it('an edited model fact is no longer undoable by remember_fact (the guard sees the user own fact)', () => {
    const { db } = open();
    const saved = db.addMemoryFact(fact('Likes tea.', null));
    if (!saved.ok) throw new Error('the fact must be stored');
    expect(db.updateMemoryFact(saved.id, 'Likes coffee.', NOW + 1).ok).toBe(true);
    expect(db.deleteMemoryFact(saved.id, { source: 'model', createdAt: NOW })).toBe(false);
    expect(db.loadMemoryFacts(10)).toHaveLength(1);
  });

  it('a missing id → not-found; another fact with the same text → duplicate; the same fact may change its case', () => {
    const { db } = open();
    const a = db.addMemoryFact(fact('Likes tea.', null));
    const b = db.addMemoryFact(fact('Has a cat.', null));
    if (!a.ok || !b.ok) throw new Error('the facts must be stored');
    expect(db.updateMemoryFact(b.id + 100, 'x', NOW)).toEqual({ ok: false, code: 'not-found' });
    expect(db.updateMemoryFact(b.id, '  likes   TEA. ', NOW)).toEqual({ ok: false, code: 'duplicate' });
    expect(db.updateMemoryFact(a.id, 'LIKES TEA.', NOW)).toEqual({ ok: true });
    expect(db.loadMemoryFacts(10).map((f) => f.text)).toEqual(['Has a cat.', 'LIKES TEA.']);
  });

  it('a duplicate differing only in spacing or case is refused and leaves both facts as they were', () => {
    const { db } = open();
    const a = db.addMemoryFact(fact('Likes green tea.', null));
    const b = db.addMemoryFact(fact('Has a cat.', null));
    if (!a.ok || !b.ok) throw new Error('the facts must be stored');
    expect(db.updateMemoryFact(b.id, '\tLIKES  green TEA. ', NOW + 5)).toEqual({ ok: false, code: 'duplicate' });
    expect(db.loadMemoryFacts(10)).toEqual([
      expect.objectContaining({ id: b.id, text: 'Has a cat.', source: 'model', updatedAt: NOW }),
      expect.objectContaining({ id: a.id, text: 'Likes green tea.', source: 'model', updatedAt: NOW }),
    ]);
  });

  it('saving a fact with its own text (once cleaned) is a no-op success: source and updatedAt stay', () => {
    const { db } = open();
    const a = db.addMemoryFact(fact('Likes tea.', null));
    if (!a.ok) throw new Error('the fact must be stored');
    expect(db.updateMemoryFact(a.id, '  Likes tea.​ ', NOW + 5)).toEqual({ ok: true });
    expect(db.loadMemoryFacts(10)).toEqual([
      expect.objectContaining({ id: a.id, text: 'Likes tea.', source: 'model', updatedAt: NOW }),
    ]);
    // Still the model's own untouched fact: remember_fact's guarded undo may remove it.
    expect(db.deleteMemoryFact(a.id, { source: 'model', createdAt: NOW })).toBe(true);
  });

  it('a real edit makes a model fact the user own; a missing id is not-found and changes nothing', () => {
    const { db } = open();
    const a = db.addMemoryFact(fact('Likes tea.', null));
    if (!a.ok) throw new Error('the fact must be stored');
    expect(db.updateMemoryFact(a.id + 1, 'Likes coffee.', NOW + 1)).toEqual({ ok: false, code: 'not-found' });
    expect(db.loadMemoryFacts(10)).toEqual([expect.objectContaining({ text: 'Likes tea.', source: 'model' })]);
    expect(db.updateMemoryFact(a.id, 'Likes coffee.', NOW + 1)).toEqual({ ok: true });
    expect(db.loadMemoryFacts(10)).toEqual([
      expect.objectContaining({ id: a.id, text: 'Likes coffee.', source: 'user', updatedAt: NOW + 1 }),
    ]);
  });

  it('a text outside the schema (empty once cleaned, over the cap) or a bad id / stamp is a caller bug', () => {
    const { db } = open();
    const a = db.addMemoryFact(fact('Likes tea.', null));
    if (!a.ok) throw new Error('the fact must be stored');
    expect(() => db.updateMemoryFact(a.id, '​⁠', NOW)).toThrow(TypeError);
    expect(() => db.updateMemoryFact(a.id, 'x'.repeat(MEMORY_FACTS.textMax + 1), NOW)).toThrow(TypeError);
    expect(() => db.updateMemoryFact(0, 'x', NOW)).toThrow(TypeError);
    expect(() => db.updateMemoryFact(a.id, 'x', 1.5)).toThrow(TypeError);
    expect(db.loadMemoryFacts(10).map((f) => f.text)).toEqual(['Likes tea.']);
  });
});

describe('measured replies (M2-23)', () => {
  const reply = (conversationId: number, createdAt: number, tokens: number | null) => ({
    conversationId,
    role: 'assistant' as const,
    text: 'ok',
    emotion: 'neutral',
    createdAt,
    inputTokens: tokens,
    outputTokens: tokens,
    taint: [],
  });

  it('counts model replies (with token counts) from a stamp on and sums their tokens; template lines, user rows and aborted turns do not count', () => {
    const { db } = open();
    const id = db.startConversation('pixmates.maid', NOW - DAY_MS);
    if (id === undefined) throw new Error('the conversation must be stored');
    db.addMessage(reply(id, NOW - DAY_MS, 10));
    db.addMessage(reply(id, NOW, 10));
    // A template line (no model call): no token counts.
    db.addMessage(reply(id, NOW + 1, null));
    // The user row of every turn, also of an aborted / failed one (which stores no assistant row).
    db.addMessage({ ...reply(id, NOW + 2, null), role: 'user', emotion: null });
    db.addMessage({ ...reply(id, NOW + 2, 7), role: 'user', emotion: null });
    db.addMessage(reply(id, NOW + 3, 0));
    expect(db.measuredReplies(NOW)).toEqual({ replies: 2, tokens: 20 });
    expect(db.measuredReplies(NOW - DAY_MS)).toEqual({ replies: 3, tokens: 40 });
    expect(db.measuredReplies(NOW + 4)).toEqual({ replies: 0, tokens: 0 });
    expect(() => db.measuredReplies(-1)).toThrow(TypeError);
  });

  it('an unreadable database → undefined', () => {
    mkdirSync(file());
    expect(open().db.measuredReplies(NOW)).toBeUndefined();
  });
});

describe('daily usage (migration 002, M2-16)', () => {
  const step = (over: Partial<UsageStep> = {}): UsageStep => ({
    day: 20_500,
    provider: 'haiku',
    model: 'claude-haiku-5-5',
    usage: {
      inputTokens: 3_000,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 500,
      outputTokens: 200,
      reasoningTokens: 50,
    },
    costMicroUsd: 320,
    ...over,
  });

  it('v2 fixture: the stored row reads back', () => {
    fromFixture(2);
    const { db } = open();
    expect(db.loadUsage(20_421, 20_421)).toEqual([
      {
        day: 20_421,
        provider: 'haiku',
        model: 'claude-haiku-5-5',
        requests: 2,
        input: 4_700,
        cacheRead: 1_500,
        cacheWrite: 1_500,
        output: 400,
        costMicroUsd: 851,
      },
    ]);
  });

  it('each step adds one request and its counts to the row of its day, provider and model', () => {
    const { db } = open();
    expect(db.addUsage(step())).toBe(true);
    expect(db.addUsage(step({ costMicroUsd: 80 }))).toBe(true);
    expect(db.addUsage(step({ provider: 'opus', model: 'claude-opus-5-5' }))).toBe(true);
    expect(db.addUsage(step({ day: 20_501 }))).toBe(true);
    const rows = db.loadUsage(20_500, 20_500);
    expect(rows).toHaveLength(2);
    expect(rows?.find((r) => r.provider === 'haiku')).toEqual({
      day: 20_500,
      provider: 'haiku',
      model: 'claude-haiku-5-5',
      requests: 2,
      input: 6_000,
      cacheRead: 2_000,
      cacheWrite: 1_000,
      output: 400,
      costMicroUsd: 400,
    });
    expect(db.loadUsage(20_500, 20_501)).toHaveLength(3);
    expect(db.loadUsage(20_502, 20_600)).toEqual([]);
  });

  it('a step or range outside the schema throws (a caller bug)', () => {
    const { db } = open();
    expect(() => db.addUsage(step({ costMicroUsd: -1 }))).toThrow(TypeError);
    expect(() => db.addUsage(step({ model: '' }))).toThrow(TypeError);
    expect(() => db.addUsage(step({ day: 1.5 }))).toThrow(TypeError);
    expect(() => db.loadUsage(2, 1)).toThrow(TypeError);
    expect(db.loadUsage(0, 100_000)).toEqual([]);
  });
});

describe('history pruning on open', () => {
  const KEEP_MS = HISTORY_KEEP_DAYS * DAY_MS;
  const counts = () =>
    raw((db) => ({
      conversations: db
        .prepare('SELECT id FROM conversations ORDER BY id')
        .all()
        .map((r) => r['id']),
      messages: db
        .prepare('SELECT id FROM messages ORDER BY id')
        .all()
        .map((r) => r['id']),
      facts: db.prepare('SELECT id, conversation_id AS c FROM memory_facts ORDER BY id').all(),
      usage: db.prepare('SELECT count(*) AS n FROM usage_daily').get()?.['n'],
    }));

  it(`keeps messages of the last HISTORY_KEEP_DAYS (${String(HISTORY_KEEP_DAYS)}): a message exactly at the cutoff stays`, () => {
    fromFixture(2);
    open(1764374405000 + KEEP_MS).db.close();
    expect(counts()).toEqual({
      conversations: [1, 2],
      messages: [2, 3, 4],
      facts: [
        { id: 1, c: 1 },
        { id: 2, c: null },
      ],
      usage: 1,
    });
  });

  it('older messages go; a conversation left empty goes; its facts stay with no conversation; usage stays', () => {
    fromFixture(2);
    const { db, log } = open(1764374405000 + KEEP_MS + 1);
    expect(db.persistence()).toBe('persistent');
    expect(db.loadMessages(1, 10)).toEqual([]);
    db.close();
    expect(counts()).toEqual({
      conversations: [2],
      messages: [3, 4],
      facts: [
        { id: 1, c: null },
        { id: 2, c: null },
      ],
      usage: 1,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it('a conversation started long ago keeps its recent messages', () => {
    const { db } = open(NOW);
    const id = db.startConversation('pixmates.maid', NOW - 2 * KEEP_MS) ?? -1;
    db.addMessage(user(id, 'old', NOW - 2 * KEEP_MS));
    db.addMessage(user(id, 'new', NOW - 1));
    db.close();
    expect(
      open(NOW)
        .db.loadMessages(id, 10)
        .map((m) => m.text),
    ).toEqual(['new']);
  });

  it('runs on every fixture version without a log', () => {
    for (const version of FIXTURE_VERSIONS) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      fromFixture(version);
      const { db, log } = open(NOW + 10 * KEEP_MS);
      expect(db.persistence()).toBe('persistent');
      db.close();
      expect(log).not.toHaveBeenCalled();
    }
  });

  it('a prune that fails is skipped and logged with its code; the database stays usable', () => {
    fromFixture(2);
    raw((other) => {
      other.exec("CREATE TRIGGER keep BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'kept'); END;");
    });
    const { db, log } = open(NOW + 10 * KEEP_MS);
    expect(db.persistence()).toBe('persistent');
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toMatch(/prune skipped \(SQLITE_[A-Z]+\)/u);
    expect(db.loadMessages(1, 10)).toHaveLength(2);
    const id = db.startConversation('pixmates.maid', NOW + 10 * KEEP_MS);
    expect(id).toBeTypeOf('number');
    expect(raw((other) => other.prepare('PRAGMA journal_mode').get()?.['journal_mode'])).toBe('wal');
  });

  it('a clock behind the newest stored message skips the prune (logged): nothing is judged against it', () => {
    const { db } = open(NOW);
    const id = db.startConversation('pixmates.maid', NOW - 2 * KEEP_MS) ?? -1;
    db.addMessage(user(id, 'old', NOW - 2 * KEEP_MS));
    db.addMessage(user(id, 'from the future', NOW + DAY_MS));
    db.close();
    const again = open(NOW);
    expect(again.db.loadMessages(id, 10).map((m) => m.text)).toEqual(['old', 'from the future']);
    expect(again.log).toHaveBeenCalledOnce();
    expect(again.log.mock.calls[0]?.[0]).toContain('prune skipped');
    expect(again.db.persistence()).toBe('persistent');
  });

  it('never prunes a read-only (newer) database', () => {
    fromFixture(2);
    raw((other) => {
      other.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const before = hash(file());
    open(NOW + 10 * KEEP_MS).db.close();
    expect(hash(file())).toBe(before);
  });
});

describe('bounded quick_check at open', () => {
  /** Grows the file past the full-check bound with overflow pages of a filler table created after the schema. */
  const growPastBound = (): void => {
    raw((db) => {
      db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE filler (x BLOB);');
      const insert = db.prepare('INSERT INTO filler VALUES (zeroblob(?))');
      const chunk = 1 << 20;
      for (let i = 0; i <= QUICK_CHECK_FULL_MAX_BYTES / chunk; i += 1) insert.run(chunk);
    });
    expect(readFileSync(file()).length).toBeGreaterThan(QUICK_CHECK_FULL_MAX_BYTES);
  };
  /** Overwrites `length` bytes at the start of page `n` (1-based). */
  const damagePage = (n: number, length = 3000): void => {
    const bytes = readFileSync(file());
    const page = bytes.readUInt16BE(16);
    bytes.fill(0x41, page * (n - 1), page * (n - 1) + length);
    writeFileSync(file(), bytes);
  };

  it('above the bound only the small tables are checked: damage in a large table is not a reason to replace', () => {
    fromFixture(2);
    growPastBound();
    const pages = readFileSync(file()).length / readFileSync(file()).readUInt16BE(16);
    damagePage(pages - 2);
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(db.loadMood('pixmates.maid')?.mood).toBe(61.833333333333336);
    expect(existsSync(backup())).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('above the bound damage in a checked table (the mood index) still counts as corrupt', () => {
    fromFixture(2);
    growPastBound();
    // Page 3 = character_state's primary-key index (the fixture creates it first).
    damagePage(3);
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(existsSync(backup())).toBe(true);
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('quick_check');
  });
});

describe('handoffs (migration 003, M4-12)', () => {
  const handoff = (title: string, tainted = false): NewHandoff => ({ title, body: `Body of ${title}.`, tainted });
  const statuses = () =>
    raw((db) => db.prepare('SELECT id, status, taken_at AS takenAt FROM handoffs ORDER BY id').all());
  const fill = (db: Db, count: number, at = NOW): void => {
    for (let i = 0; i < count; i += 1) {
      expect(db.handoffs.insertReady(handoff(`task ${String(i)}`), at + i)).toMatchObject({ ok: true });
    }
  };

  it('is the HandoffSource get_handoff takes from', () => {
    const { db } = open();
    const source: HandoffSource = db.handoffs;
    expect(source.takeOldest(NOW)).toBeNull();
  });

  it('v3 fixture: the oldest ready row once, the one past the TTL marked expired, then the next, then none', () => {
    fromFixture(3);
    const { db, log } = open();
    expect(db.handoffs.takeOldest(NOW + 1)).toEqual({
      id: 2,
      title: 'Fix the flaky date test',
      body: 'The date test fails near midnight UTC; pin the clock in the test.',
      createdAt: 1764457200000,
      tainted: true,
    });
    expect(db.handoffs.takeOldest(NOW + 2)).toMatchObject({ title: 'Split the settings page', tainted: false });
    expect(db.handoffs.takeOldest(NOW + 3)).toBeNull();
    db.close();
    expect(statuses()).toEqual([
      { id: 1, status: 'taken', takenAt: 1764455400000 },
      { id: 2, status: 'taken', takenAt: NOW + 1 },
      { id: 3, status: 'withdrawn', takenAt: null },
      { id: 4, status: 'expired', takenAt: null },
      { id: 5, status: 'taken', takenAt: NOW + 2 },
    ]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([1, 2])('v%i → v3: old rows kept, the queue starts empty and works', (version) => {
    fromFixture(version);
    const { db, log } = open();
    expect(db.loadMood('pixmates.maid')?.mood).toBe(61.833333333333336);
    expect(db.handoffs.listForSettings(NOW)).toEqual([]);
    expect(db.handoffs.insertReady(handoff('first'), NOW)).toEqual({ ok: true, id: 1 });
    expect(db.handoffs.takeOldest(NOW)).toEqual({
      id: 1,
      title: 'first',
      body: 'Body of first.',
      createdAt: NOW,
      tainted: false,
    });
    expect(log).not.toHaveBeenCalled();
  });

  describe('CHECK constraints (a backstop under db.ts)', () => {
    const insertRaw = (title: string, body: string, status: string, tainted: number): void => {
      raw((db) => {
        db.prepare('INSERT INTO handoffs (title, body, status, created_at, tainted) VALUES (?, ?, ?, ?, ?)').run(
          title,
          body,
          status,
          NOW,
          tainted,
        );
      });
    };
    beforeEach(() => {
      fromFixture(3);
    });

    it('accept the content caps exactly', () => {
      expect(() => {
        insertRaw('t'.repeat(HANDOFF_TITLE_MAX), 'b'.repeat(HANDOFF_BODY_MAX), 'ready', 1);
      }).not.toThrow();
    });

    it.each([
      ['a title over the cap', 't'.repeat(HANDOFF_TITLE_MAX + 1), 'body', 'ready', 0],
      ['an empty title', '', 'body', 'ready', 0],
      ['a body over the cap', 'title', 'b'.repeat(HANDOFF_BODY_MAX + 1), 'ready', 0],
      ['an empty body', 'title', '', 'ready', 0],
      ['a draft status', 'title', 'body', 'draft', 0],
      ['a tainted flag other than 0/1', 'title', 'body', 'ready', 2],
    ])('reject %s', (_, title, body, status, tainted) => {
      expect(() => {
        insertRaw(title, body, status, tainted);
      }).toThrow(/CHECK constraint failed/u);
    });
  });

  it('insertReady refuses text outside the content caps (a caller bug) and stores nothing', () => {
    const { db } = open();
    for (const bad of [
      { title: '', body: 'b', tainted: false },
      { title: 't'.repeat(HANDOFF_TITLE_MAX + 1), body: 'b', tainted: false },
      { title: 't', body: '', tainted: false },
      { title: 't', body: 'b'.repeat(HANDOFF_BODY_MAX + 1), tainted: false },
    ]) {
      expect(() => db.handoffs.insertReady(bad, NOW)).toThrow(TypeError);
    }
    expect(() => db.handoffs.insertReady(handoff('t'), -1)).toThrow(TypeError);
    expect(db.handoffs.takeOldest(NOW)).toBeNull();
  });

  it('takes the oldest by created_at, ties by id, whatever the insert order', () => {
    const { db } = open();
    db.handoffs.insertReady(handoff('newest'), NOW - 1);
    db.handoffs.insertReady(handoff('tie A'), NOW - 2);
    db.handoffs.insertReady(handoff('tie B'), NOW - 2);
    const titles = [1, 2, 3, 4].map(() => db.handoffs.takeOldest(NOW)?.title ?? null);
    expect(titles).toEqual(['tie A', 'tie B', 'newest', null]);
  });

  it('two connections on one ready row: exactly one gets it', () => {
    const first = open().db;
    const second = open().db;
    first.handoffs.insertReady(handoff('only one'), NOW);
    const takes = [second.handoffs.takeOldest(NOW), first.handoffs.takeOldest(NOW)];
    expect(takes.filter((take) => take !== null)).toEqual([
      { id: 1, title: 'only one', body: 'Body of only one.', createdAt: NOW, tainted: false },
    ]);
  });

  it('a take blocked by another writer hands nothing out and leaves the row ready', () => {
    const { db, log } = open();
    db.handoffs.insertReady(handoff('waiting'), NOW);
    const other = new DatabaseSync(file(), { timeout: 0 });
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(db.handoffs.takeOldest(NOW)).toBeNull();
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(log.mock.calls.map(([line]) => line)).toEqual([expect.stringMatching(/not saved \(SQLITE_BUSY\)/u)]);
    expect(db.handoffs.takeOldest(NOW)?.title).toBe('waiting');
  });

  it('TTL: a ready row exactly HANDOFF_TTL_MS old is expired (marked at read); one ms younger is taken', () => {
    const { db } = open();
    db.handoffs.insertReady(handoff('stale'), NOW - HANDOFF_TTL_MS);
    db.handoffs.insertReady(handoff('fresh'), NOW - HANDOFF_TTL_MS + 1);
    expect(db.handoffs.listForSettings(NOW).map(({ title, status }) => ({ title, status }))).toEqual([
      { title: 'fresh', status: 'ready' },
      { title: 'stale', status: 'expired' },
    ]);
    // Listing writes nothing: both are still stored as ready.
    expect(statuses().map((row) => row['status'])).toEqual(['ready', 'ready']);
    expect(db.handoffs.takeOldest(NOW)?.title).toBe('fresh');
    expect(statuses().map((row) => row['status'])).toEqual(['expired', 'taken']);
  });

  it(`queue cap: HANDOFF_QUEUE_MAX (${String(HANDOFF_QUEUE_MAX)}) ready rows, then queue-full until one leaves`, () => {
    const { db } = open();
    fill(db, HANDOFF_QUEUE_MAX);
    expect(db.handoffs.insertReady(handoff('one too many'), NOW + 10)).toEqual({ ok: false, code: 'queue-full' });
    expect(db.handoffs.takeOldest(NOW + 10)?.title).toBe('task 0');
    expect(db.handoffs.insertReady(handoff('room again'), NOW + 11)).toMatchObject({ ok: true });
    expect(db.handoffs.insertReady(handoff('full again'), NOW + 12)).toEqual({ ok: false, code: 'queue-full' });
    // Expired rows do not hold a place.
    expect(db.handoffs.insertReady(handoff('after the TTL'), NOW + 20 + HANDOFF_TTL_MS)).toMatchObject({ ok: true });
    expect(statuses().filter((row) => row['status'] === 'expired')).toHaveLength(HANDOFF_QUEUE_MAX);
  });

  it('withdraw: a ready row only, once; it is never taken', () => {
    const { db } = open();
    const kept = db.handoffs.insertReady(handoff('kept'), NOW);
    const gone = db.handoffs.insertReady(handoff('gone'), NOW - 1);
    if (!kept.ok || !gone.ok) throw new Error('not stored');
    expect(db.handoffs.withdraw(gone.id)).toBe(true);
    expect(db.handoffs.withdraw(gone.id)).toBe(false);
    expect(db.handoffs.withdraw(999)).toBe(false);
    expect(db.handoffs.takeOldest(NOW)?.title).toBe('kept');
    expect(db.handoffs.withdraw(kept.id)).toBe(false);
    expect(statuses().map((row) => row['status'])).toEqual(['taken', 'withdrawn']);
    expect(() => db.handoffs.withdraw(0)).toThrow(TypeError);
  });

  it('listForSettings: ≤ HANDOFF_QUEUE_MAX rows without bodies, ready first, newest first', () => {
    fromFixture(3);
    const { db } = open();
    const list = db.handoffs.listForSettings(NOW);
    expect(list).toEqual([
      { id: 5, title: 'Split the settings page', createdAt: 1764459600000, tainted: false, status: 'ready' },
      { id: 2, title: 'Fix the flaky date test', createdAt: 1764457200000, tainted: true, status: 'ready' },
      { id: 3, title: 'Bump the linter', createdAt: 1764459000000, tainted: false, status: 'withdrawn' },
      { id: 1, title: 'Rename the config loader', createdAt: 1764453600000, tainted: false, status: 'taken' },
      { id: 4, title: 'Add a README badge', createdAt: 1764374399000, tainted: false, status: 'expired' },
    ]);
    fill(db, 3, NOW + 1);
    expect(db.handoffs.listForSettings(NOW + 10)).toHaveLength(HANDOFF_QUEUE_MAX);
    expect(db.handoffs.listForSettings(NOW + 10).every((item) => item.status === 'ready')).toBe(true);
  });

  it(`prune at open: rows older than HANDOFF_KEEP_DAYS (${String(HANDOFF_KEEP_DAYS)}) go, any status; the cutoff stays`, () => {
    fromFixture(3);
    // Row 4 (the oldest) is exactly at the cutoff; the rest are younger.
    const cutoffNow = 1764374399000 + HANDOFF_KEEP_DAYS * DAY_MS;
    open(cutoffNow).db.close();
    expect(statuses().map((row) => row['id'])).toEqual([1, 2, 3, 4, 5]);
    open(cutoffNow + 1).db.close();
    expect(statuses().map((row) => row['id'])).toEqual([1, 2, 3, 5]);
    open(1764459600000 + HANDOFF_KEEP_DAYS * DAY_MS + 1).db.close();
    expect(statuses()).toEqual([]);
  });

  it('a clock behind the newest handoff skips the prune (logged)', () => {
    const { db } = open(NOW);
    db.handoffs.insertReady(handoff('from the future'), NOW + DAY_MS);
    db.close();
    const again = open(NOW + DAY_MS - 1);
    expect(again.log.mock.calls[0]?.[0]).toContain('prune skipped');
    again.db.close();
    expect(statuses()).toHaveLength(1);
  });

  it('a read-only (newer) database hands nothing out and is never written', () => {
    fromFixture(3);
    raw((other) => {
      other.exec(`PRAGMA user_version = ${String(DB_VERSION + 1)}`);
    });
    const before = hash(file());
    const { db } = open();
    expect(db.handoffs.takeOldest(NOW)).toBeNull();
    expect(db.handoffs.insertReady(handoff('nope'), NOW)).toEqual({ ok: false, code: 'not-stored' });
    expect(db.handoffs.withdraw(2)).toBe(false);
    expect(db.handoffs.listForSettings(NOW)).toHaveLength(HANDOFF_QUEUE_MAX);
    db.close();
    expect(hash(file())).toBe(before);
  });

  it('titles and bodies never reach the log, on success or failure', () => {
    const { db, log } = open();
    const secret: NewHandoff = { title: `${SECRET} title`, body: `${SECRET} body`, tainted: true };
    expect(db.handoffs.insertReady(secret, NOW)).toMatchObject({ ok: true });
    db.handoffs.listForSettings(NOW);
    raw((other) => {
      other.exec(`CREATE TRIGGER stuck BEFORE UPDATE ON handoffs BEGIN SELECT RAISE(ABORT, 'stuck'); END;
                  CREATE TRIGGER stuck_insert BEFORE INSERT ON handoffs BEGIN SELECT RAISE(ABORT, 'stuck'); END;`);
    });
    expect(db.handoffs.takeOldest(NOW)).toBeNull();
    expect(db.handoffs.insertReady(secret, NOW)).toEqual({ ok: false, code: 'not-stored' });
    raw((other) => {
      other.exec('DROP TRIGGER stuck; DROP TRIGGER stuck_insert;');
    });
    expect(db.handoffs.takeOldest(NOW)).toMatchObject({ title: secret.title, body: secret.body });
    expect(log).toHaveBeenCalled();
    expectClean(log);
  });

  it('every call throws after close', () => {
    const { db } = open();
    db.close();
    expect(() => db.handoffs.takeOldest(NOW)).toThrow(/after close/u);
    expect(() => db.handoffs.insertReady(handoff('x'), NOW)).toThrow(/after close/u);
    expect(() => db.handoffs.withdraw(1)).toThrow(/after close/u);
    expect(() => db.handoffs.listForSettings(NOW)).toThrow(/after close/u);
  });
});
