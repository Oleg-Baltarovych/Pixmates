import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOOD_FLUSH_MS } from '../../../src/content/mood.ts';
import type { MoodState } from '../../../src/core/types.ts';
import type { Db } from '../../../src/main/storage/db.ts';
import { MoodBuffer } from '../../../src/main/storage/moods.ts';
import { unsavedStores, type StoragePersistence } from '../../../src/main/storage/persistence.ts';

/** A `Db` in memory that records each `saveMoods` batch. */
function memoryDb(stored: Record<string, MoodState> = {}) {
  const batches: (readonly (readonly [string, MoodState])[])[] = [];
  let throws = false;
  const db: Pick<Db, 'loadMood' | 'saveMoods'> = {
    loadMood: (id) => stored[id],
    saveMoods: (entries) => {
      if (throws) throw new TypeError('mood outside the schema');
      batches.push(entries);
      for (const [id, mood] of entries) stored[id] = mood;
    },
  };
  return {
    db,
    batches,
    stored,
    fail: () => {
      throws = true;
    },
  };
}

const mood = (value: number, updatedAt = 1_000): MoodState => ({ mood: value, affinity: 1, updatedAt });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('MoodBuffer (PersistMood writes, SPEC §4.5, plan M1-22)', () => {
  it('writes nothing at once, then the last value per character in one batch MOOD_FLUSH_MS after the first change', () => {
    const { db, batches } = memoryDb();
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    buffer.persist('pixmates.maid', mood(55));
    vi.advanceTimersByTime(MOOD_FLUSH_MS / 2);
    buffer.persist('pixmates.maid', mood(60));
    buffer.persist('pixmates.goth', mood(52));
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(MOOD_FLUSH_MS / 2);
    expect(batches).toEqual([
      [
        ['pixmates.maid', mood(60)],
        ['pixmates.goth', mood(52)],
      ],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a steady stream of changes still writes every MOOD_FLUSH_MS (never postponed forever)', () => {
    const { db, batches } = memoryDb();
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    for (let t = 0; t < 3 * MOOD_FLUSH_MS; t += 1_000) {
      buffer.persist('pixmates.maid', mood(50 + t / 1_000));
      vi.advanceTimersByTime(1_000);
    }
    expect(batches.length).toBe(3);
  });

  it('load sees a buffered value before it is written, else the stored one, else nothing', () => {
    const { db } = memoryDb({ 'pixmates.goth': mood(70) });
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    buffer.persist('pixmates.maid', mood(61));
    expect(buffer.load('pixmates.maid')).toEqual(mood(61));
    expect(buffer.load('pixmates.goth')).toEqual(mood(70));
    expect(buffer.load('pixmates.witch')).toBeUndefined();
  });

  it('flush (a switch commits) writes at once and cancels the pending write', () => {
    const { db, batches } = memoryDb();
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    buffer.persist('pixmates.maid', mood(58));
    buffer.flush();
    expect(batches).toEqual([[['pixmates.maid', mood(58)]]]);
    expect(vi.getTimerCount()).toBe(0);
    buffer.flush();
    expect(batches.length).toBe(1);
  });

  it('dispose (quit) flushes, leaves no timer and ignores later changes', () => {
    const { db, batches } = memoryDb();
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    buffer.persist('pixmates.maid', mood(58));
    buffer.dispose();
    buffer.persist('pixmates.maid', mood(90));
    vi.advanceTimersByTime(2 * MOOD_FLUSH_MS);
    expect(batches).toEqual([[['pixmates.maid', mood(58)]]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after dispose a late load (tray / menu during quit) reads nothing, so it never touches the closed DB', () => {
    const { db } = memoryDb({ 'pixmates.maid': mood(70) });
    const loadMood = vi.spyOn(db, 'loadMood');
    const buffer = new MoodBuffer({ db, log: vi.fn() });
    buffer.dispose();
    expect(buffer.load('pixmates.maid')).toBeUndefined();
    expect(loadMood).not.toHaveBeenCalled();
  });

  it('a write that throws is logged and dropped, never thrown into the caller', () => {
    const { db, fail } = memoryDb();
    const log = vi.fn();
    const buffer = new MoodBuffer({ db, log });
    fail();
    buffer.persist('pixmates.maid', mood(58));
    expect(() => {
      buffer.flush();
    }).not.toThrow();
    expect(log).toHaveBeenCalledWith('[moods] write failed: TypeError');
  });
});

describe('unsavedStores ("changes not saved", M1-18/19 review)', () => {
  it('names every store that is not persistent, with its state', () => {
    const store = (state: StoragePersistence) => ({ persistence: () => state });
    expect(unsavedStores({ settings: store('persistent'), db: store('persistent') })).toEqual([]);
    expect(unsavedStores({ settings: store('read-only'), db: store('unavailable') })).toEqual([
      'settings: read-only',
      'db: unavailable',
    ]);
    expect(unsavedStores({ settings: store('write-failed'), db: store('persistent') })).toEqual([
      'settings: write-failed',
    ]);
  });
});
