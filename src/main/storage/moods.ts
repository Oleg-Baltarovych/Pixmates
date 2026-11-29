// Per-character mood writes (SPEC §4.5, plan M1-22): the core's `PersistMood` values are buffered per character id
// (last value wins) and written in one `saveMoods` transaction `MOOD_FLUSH_MS` after the first change, at once on a
// switch commit (`flush`), on a Windows session end and on quit (`dispose`). A throttle, not a debounce: later
// changes never push the write back. Values go to the DB exactly as the core emitted them (unrounded,
// the core's `updatedAt`; D-28). Writes stay off the hot path: one timer, no write per petting.
import { MOOD_FLUSH_MS } from '../../content/mood.ts';
import type { CharacterId, MoodState } from '../../core/types.ts';
import type { MoodPort } from '../stage/controller.ts';
import type { Db } from './db.ts';

export interface MoodBufferDeps {
  readonly db: Pick<Db, 'loadMood' | 'saveMoods'>;
  /** One line per failure, no mood data. */
  readonly log: (message: string) => void;
}

export class MoodBuffer implements MoodPort {
  readonly #deps: MoodBufferDeps;
  readonly #pending = new Map<CharacterId, MoodState>();
  #timer: NodeJS.Timeout | undefined;
  #disposed = false;

  constructor(deps: MoodBufferDeps) {
    this.#deps = deps;
  }

  /**
   * The buffered value if a write is pending, else the stored one; undefined = never stored, or after quit (the DB
   * closes right after `dispose`; a late tray / menu call during quit must not reach it).
   */
  load(id: CharacterId): MoodState | undefined {
    if (this.#disposed) return undefined;
    return this.#pending.get(id) ?? this.#deps.db.loadMood(id);
  }

  persist(id: CharacterId, mood: MoodState): void {
    if (this.#disposed) return;
    // Re-inserted, so the batch lists characters in the order of their last change.
    this.#pending.delete(id);
    this.#pending.set(id, mood);
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.flush();
    }, MOOD_FLUSH_MS);
  }

  /** Writes every buffered mood now (one transaction) and cancels the pending write. */
  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#pending.size === 0) return;
    const entries = [...this.#pending];
    this.#pending.clear();
    try {
      this.#deps.db.saveMoods(entries);
    } catch (error: unknown) {
      // A value outside the schema or a closed DB is a bug; a disk error never throws (db.ts logs it).
      this.#deps.log(`[moods] write failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  /** Quit: the last flush; later changes are ignored (the DB closes next). Idempotent. */
  dispose(): void {
    this.flush();
    this.#disposed = true;
  }
}
