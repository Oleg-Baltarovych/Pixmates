import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NEW_CHARACTER_MOOD } from '../../../src/content/mood.ts';
import { moodAt } from '../../../src/core/mood.ts';
import type { MoodState } from '../../../src/core/types.ts';
import { DB_BACKUP_FILE, DB_FILE, DB_VERSION, openDb } from '../../../src/main/storage/db.ts';
import type { Db } from '../../../src/main/storage/db.ts';
import { MIGRATIONS } from '../../../src/main/storage/migrations/index.ts';

const FIXTURES = join(import.meta.dirname, '../../fixtures/db');
/** Every committed fixture, oldest first; a new schema version adds one (/db-migration). */
const FIXTURE_VERSIONS = [0, 1] as const;
const HOUR_MS = 3_600_000;

let dir: string;
const opened: Db[] = [];
const file = (): string => join(dir, DB_FILE);
const backup = (): string => join(dir, DB_BACKUP_FILE);
const newLog = () => vi.fn<(message: string) => void>();
const open = () => {
  const log = newLog();
  const db = openDb({ dir, log });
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
/** Columns (name, type, not null, pk) and strictness of each table: the shape a migration must produce. */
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
        columns: db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid').all(name),
      };
    });
const hash = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-db-'));
});
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.useRealTimers();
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
    db.close();
    expect(raw((check) => ({ version: userVersion(check), schema: schemaOf(check) }))).toEqual({
      version: 0,
      schema: before,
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

  it('close is idempotent; a write after close is a caller bug', () => {
    const { db } = open();
    db.close();
    db.close();
    expect(() => {
      db.saveMoods([['pixmates.maid', maid]]);
    }).toThrow();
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

  it('not a database → copied to the one backup slot (overwritten), then recreated at the current version', () => {
    writeFileSync(file(), garbage);
    writeFileSync(`${file()}-wal`, 'stale wal');
    writeFileSync(backup(), 'an older backup');
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(readFileSync(backup(), 'utf8')).toBe(garbage);
    db.saveMoods([['pixmates.maid', { mood: 55.5, affinity: 1.25, updatedAt: 3 }]]);
    db.close();
    expect(raw(userVersion)).toBe(DB_VERSION);
    expect(open().db.loadMood('pixmates.maid')).toEqual({ mood: 55.5, affinity: 1.25, updatedAt: 3 });
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('damaged pages (quick_check fails) → backed up and recreated', () => {
    fromFixture(1);
    raw((db) => {
      db.exec('CREATE TABLE filler (x TEXT); CREATE INDEX filler_x ON filler (x);');
      const insert = db.prepare('INSERT INTO filler VALUES (?)');
      for (let i = 0; i < 400; i += 1) insert.run(`${SECRET}-${String(i)}`);
      db.exec('PRAGMA journal_mode = DELETE');
    });
    const bytes = readFileSync(file());
    const page = bytes.readUInt16BE(16);
    bytes.fill(0x41, page * 2, page * 2 + 3000);
    writeFileSync(file(), bytes);
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
    expect(readFileSync(backup())).toEqual(bytes);
    expect(db.loadMood('pixmates.maid')).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a backup that cannot be written is logged, and the database is still recreated', () => {
    writeFileSync(file(), garbage);
    mkdirSync(backup());
    const { db, log } = open();
    expect(db.persistence()).toBe('persistent');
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
});
