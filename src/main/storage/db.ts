// The SQLite database `pixmates.db` (ADR 008, plan M1-19, SPEC §4.5): the only module that imports `node:sqlite`.
// M1 keeps per-character mood here (settings stay in electron-store); M2 (migration 002, plan M2-10) adds chat
// history, memory facts and daily usage. History holds only the user's text and the assistant's `say`, each with the
// JSON taint of its turn (D-43); a taint that does not parse as `TaintSource[]` reads as `[external]`, never as clean.
// Messages older than `HISTORY_KEEP_DAYS` are pruned at open (a conversation left empty goes too; facts and usage
// stay), in its own transaction after the journal pragmas: a prune that fails is logged (`prune skipped (code)`) and
// the database stays usable; a clock behind the newest stored message or handoff skips it (an untrustworthy `now`
// judges no age). M4 (migration 003, plan M4-12) adds the handoff queue (`handoffs`): only transferred handoffs, never
// drafts; `takeOldest` hands the oldest ready one over once (one `UPDATE … RETURNING`, in a write transaction), ready
// rows past `HANDOFF_TTL_MS` are marked `expired` when the queue is read for a write, rows older than
// `HANDOFF_KEEP_DAYS` go with the history prune at open. Handoff titles and bodies are never logged.
// Every message is written with its taint: the column's DEFAULT '[]' (migration 002, committed) is never relied on.
// Values are stored exactly as the core emits them: mood and affinity unrounded, `updated_at` = the core's stamp of
// the last gain, never the time of the write (mood drift is computed from it, `core/mood.ts`).
// Opening is never destructive by surprise. An existing file is first opened read-only to read its version: a file
// from a newer app version stays read-only and is never checked, written, checkpointed or replaced. Only a file this
// version knows is checked (`quick_check`) and reopened read-write. The check reads every page of a file up to
// `QUICK_CHECK_FULL_MAX_BYTES`; a larger file (a long history) has only its small tables checked, so the cost at open
// stays bounded; damage in `messages` then shows as a skipped prune or a failed read or write, never as a replaced or
// unusable file. A file SQLite calls corrupt is copied (with its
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
import { HISTORY_KEEP_DAYS, HISTORY_ROWS_MAX, MEMORY_FACTS, SAY_MAX, USER_MESSAGE_MAX } from '../../content/ai.ts';
import {
  HANDOFF_BODY_MAX,
  HANDOFF_KEEP_DAYS,
  HANDOFF_QUEUE_MAX,
  HANDOFF_TITLE_MAX,
  HANDOFF_TTL_MS,
} from '../../content/dev.ts';
import { MOOD_RANGE } from '../../content/mood.ts';
import { PRESET_IDS, type PresetId } from '../../content/providers.ts';
import type { TokenUsage } from '../../shared/cost.ts';
import type { TaintSource } from '../../core/tools/policy.ts';
import type { CharacterId, MoodState } from '../../core/types.ts';
import { taintSourceSchema } from '../../shared/ai-worker.ts';
import { AI_WORKER_LIMITS, ANIM_NAME_MAX } from '../../shared/limits.ts';
import { PACK_ID } from '../../shared/pack.ts';
import { cleanFactText } from '../../shared/text.ts';
import { MIGRATIONS } from './migrations/index.ts';
import type { StoragePersistence } from './persistence.ts';

/** `PRAGMA user_version` after the last migration; bump with a new migration and fixture (/db-migration). */
export const DB_VERSION = 3;
export const DB_FILE = 'pixmates.db';
/** The one backup slot: the last corrupt file, copied (overwriting the slot) before it is replaced. */
export const DB_BACKUP_FILE = `${DB_FILE}.bak`;
/** Sidecar files of the WAL journal: removed with a replaced database so they are not replayed into the new one. */
const SIDECARS = ['-wal', '-shm'] as const;
/** The sidecar that holds data (commits not yet checkpointed); backed up next to the main file as `.bak-wal`. */
const WAL = '-wal';
const BUSY_TIMEOUT_MS = 1_000;
/**
 * Largest main file whose every page `quick_check` reads at open (a few ms on an SSD). Above it only
 * `BOUNDED_CHECK_TABLES` are checked: their size does not grow with the history.
 */
export const QUICK_CHECK_FULL_MAX_BYTES = 8 * 1024 * 1024;
/** Tables checked above the bound (those present): mood, conversations, facts, usage, handoffs — never `messages`. */
const BOUNDED_CHECK_TABLES = ['character_state', 'conversations', 'memory_facts', 'usage_daily', 'handoffs'] as const;
const DAY_MS = 86_400_000;
/** What an unreadable `messages.taint` reads as (D-43): treated as untrusted, never clean. */
const UNREADABLE_TAINT: readonly TaintSource[] = [{ kind: 'external' }];
/**
 * Every connection: no extension loading, defensive flag on (Node 24.22.3's `node:sqlite` supports both), foreign keys
 * enforced (Node's default, stated: pruning a conversation cascades to its messages and clears its facts' link).
 */
const CONNECTION = {
  timeout: BUSY_TIMEOUT_MS,
  allowExtension: false,
  defensive: true,
  enableForeignKeyConstraints: true,
} as const;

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
  /**
   * A new conversation with the character; its id, or undefined when nothing is stored (read-only, unavailable or a
   * failed write). Throws on an id outside the schema or after `close`.
   */
  startConversation(characterId: CharacterId, startedAt: number): number | undefined;
  /**
   * Appends a user text or an assistant `say` (never a tool result or the clipboard) with its taint. `no-conversation`:
   * the conversation does not exist (pruned, or a stale id; nothing logged); `not-stored`: read-only, unavailable or a
   * failed write. Throws on a message outside the schema (a caller bug) or after `close`.
   */
  addMessage(message: NewMessage): AddMessageResult;
  /**
   * The newest `limit` (≤ `HISTORY_ROWS_MAX`) messages of a conversation, oldest first; empty when none can be read.
   * A row outside the schema (its text over the role's cap included) is skipped; an unreadable taint reads as
   * `[external]` (each logged once per call, without the value). Throws on a limit or id outside the schema.
   */
  loadMessages(conversationId: number, limit: number): readonly StoredMessage[];
  /**
   * Saves a memory fact, its text cleaned first (`cleanFactText`: NFC, invisible characters stripped), then ≤
   * `MEMORY_FACTS.textMax`. `duplicate`: a stored fact has the same text up to case, spacing and outer whitespace;
   * `full`: `MEMORY_FACTS.storedMax` facts are stored already (a refusal, never an eviction); `no-conversation`: its
   * conversation does not exist; `not-stored`: read-only, unavailable or a failed write. Throws on a fact outside the
   * schema (empty once cleaned included: a caller bug) or after `close`.
   */
  addMemoryFact(fact: NewFact): AddFactResult;
  /**
   * The newest `limit` (≤ `MEMORY_FACTS.storedMax`) facts, newest first; empty when none can be read. A row outside the
   * schema (its text over `MEMORY_FACTS.textMax` included) is skipped and logged once per call, without its text.
   * Throws on a limit outside the schema or after `close`.
   */
  loadMemoryFacts(limit: number): readonly StoredFact[];
  /**
   * Removes one fact; true when it existed and was removed. With `guard` (the undo of `remember_fact`) only when the
   * row is still that fact: `source` and `created_at` match and it was never edited (`updated_at = created_at`), so a
   * reused id or a fact the user changed is left alone. Throws on an id outside the schema or after `close`.
   */
  deleteMemoryFact(id: number, guard?: FactGuard): boolean;
  /**
   * Removes every fact in one `DELETE` (the memory editor's «clear all», a privacy action): rows `loadMemoryFacts` skips
   * (over the text cap, outside the schema) go too. The number of rows deleted, or undefined when nothing could be
   * written (read-only, unavailable or a failed write). Throws after `close`.
   */
  clearMemoryFacts(): number | undefined;
  /**
   * The memory editor's edit (M2-23): the text cleaned and bounded as in `addMemoryFact`, the fact becomes the user's
   * (`source = 'user'`) with `updated_at = updatedAt`, so `remember_fact`'s guarded undo no longer touches it.
   * `not-found`: no such row; `duplicate`: ANOTHER fact has the same text (the same fact may change case or spacing);
   * the fact's own text again (once cleaned) is a no-op success (source and stamp stay);
   * `not-stored`: read-only, unavailable or a failed write. Throws on an id, text or stamp outside the schema or after
   * `close`.
   */
  updateMemoryFact(id: number, text: string, updatedAt: number): UpdateFactResult;
  /**
   * The model replies (assistant rows with token counts: template lines have none; a failed or aborted turn stores
   * no assistant row) stored at or after `fromMs`, and their summed input + output tokens — the measured cost per
   * message (`ai:usage`, M2-23). Undefined when the table cannot be read. Throws on a stamp outside the schema or
   * after `close`.
   */
  measuredReplies(fromMs: number): MeasuredReplies | undefined;
  /**
   * Adds one model call (one AI SDK step) to its `usage_daily` row (day × preset × model): `requests` + 1 and the
   * step's counts and cost. True when stored; false when nothing is written (read-only, unavailable or a failed write).
   * Throws on a step outside the schema (a caller bug) or after `close`.
   */
  addUsage(step: UsageStep): boolean;
  /**
   * The `usage_daily` rows of the local days `fromDay`…`toDay` (inclusive); undefined when the table cannot be read
   * (unavailable file, a failed query) — never an empty list, which means «nothing used» (the budget fails closed on
   * undefined, `ai-host/usage.ts`). A row outside the schema is skipped and logged once per call. Throws on a range
   * outside the schema or after `close`.
   */
  loadUsage(fromDay: number, toDay: number): readonly UsageRow[] | undefined;
  /** The handoff queue (SPEC §7): what «Передати» stores, `get_handoff` takes and settings lists or withdraws. */
  readonly handoffs: HandoffStore;
  /** `unavailable`: the file could not be opened or migrated, or a failed write could not be rolled back (final). */
  persistence(): StoragePersistence;
  /** Closes the file (checkpoints the WAL). Idempotent; call on quit after the last flush. */
  close(): void;
}

export interface DbOptions {
  /** Directory of `pixmates.db`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
  /** Wall-clock ms at open: messages older than `HISTORY_KEEP_DAYS` before it are pruned. */
  readonly now: number;
}

/** One model call's tokens (`shared/cost.ts` `TokenUsage`) and cost, counted under a local day (`localDay`). */
export interface UsageStep {
  readonly day: number;
  readonly provider: PresetId;
  readonly model: string;
  readonly usage: TokenUsage;
  /** Micro-USD, whole (0 for a local model or an endpoint without a price table). */
  readonly costMicroUsd: number;
}

/** `measuredReplies`: how many model replies, and their tokens. */
export interface MeasuredReplies {
  readonly replies: number;
  readonly tokens: number;
}

/** A `usage_daily` row: the sums of one day × preset × model. */
export interface UsageRow {
  readonly day: number;
  readonly provider: PresetId;
  readonly model: string;
  readonly requests: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly costMicroUsd: number;
}

export type MessageRole = 'user' | 'assistant';

export type AddMessageResult =
  { readonly ok: true; readonly id: number } | { readonly ok: false; readonly code: 'no-conversation' | 'not-stored' };

/** A message as stored: the user's text or the assistant's `say`, with the taint of its turn (D-43). */
export interface NewMessage {
  readonly conversationId: number;
  readonly role: MessageRole;
  readonly text: string;
  /** The reply's emotion (assistant); null for the user. */
  readonly emotion: string | null;
  readonly createdAt: number;
  /** The turn's provider usage (assistant), null when unknown or for the user. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly taint: readonly TaintSource[];
}

export interface StoredMessage extends NewMessage {
  readonly id: number;
}

/** Who saved a memory fact: the user in settings, or the model through `remember_fact` (D-40). */
export type FactSource = 'user' | 'model';

export interface NewFact {
  readonly text: string;
  readonly source: FactSource;
  /** The conversation it came from; null when typed in settings (or once that conversation is pruned). */
  readonly conversationId: number | null;
  readonly createdAt: number;
}

export interface StoredFact extends NewFact {
  readonly id: number;
  readonly updatedAt: number;
}

export type AddFactResult =
  | { readonly ok: true; readonly id: number }
  | { readonly ok: false; readonly code: 'duplicate' | 'full' | 'no-conversation' | 'not-stored' };

export type UpdateFactResult =
  { readonly ok: true } | { readonly ok: false; readonly code: 'not-found' | 'duplicate' | 'not-stored' };

/** What a guarded `deleteMemoryFact` requires the row to still be. */
export interface FactGuard {
  readonly source: FactSource;
  readonly createdAt: number;
}

/**
 * The handoff queue (migration 003). Every call throws on an argument outside the schema (a caller bug) or after
 * `close`; titles and bodies are never logged.
 */
export interface HandoffStore {
  /**
   * Stores a transferred handoff as `ready` at `now` (the user's own text, ≤ `HANDOFF_TITLE_MAX` / `HANDOFF_BODY_MAX`,
   * both non-empty). Ready rows past `HANDOFF_TTL_MS` are marked `expired` first; `queue-full`: `HANDOFF_QUEUE_MAX`
   * ready rows wait already (a refusal, never an eviction); `not-stored`: read-only, unavailable or a failed write.
   */
  insertReady(handoff: NewHandoff, now: number): InsertHandoffResult;
  /**
   * The oldest ready handoff created after `now − HANDOFF_TTL_MS` (ties by id), marked `taken` at `now` in the same
   * statement, so two callers never get the same row; ready rows past the TTL are marked `expired` first. Null when
   * none is ready, or nothing can be written (read-only, unavailable, a failed write).
   */
  takeOldest(now: number): TakenHandoff | null;
  /** The user withdraws a ready handoff; true when it was ready and is now `withdrawn`. */
  withdraw(id: number): boolean;
  /**
   * Up to `HANDOFF_QUEUE_MAX` rows for the settings list, without bodies: ready rows first (all of them fit), then the
   * newest others, each newest first. A ready row past the TTL reads as `expired` (nothing is written). Empty when the
   * table cannot be read; a row outside the schema is skipped and logged once per call.
   */
  listForSettings(now: number): readonly HandoffListItem[];
}

export type HandoffStatus = 'ready' | 'taken' | 'withdrawn' | 'expired';

export interface NewHandoff {
  readonly title: string;
  readonly body: string;
  /** Drafted after external data entered the conversation (SPEC §7 `drafted_after_external_data`). */
  readonly tainted: boolean;
}

export type InsertHandoffResult =
  { readonly ok: true; readonly id: number } | { readonly ok: false; readonly code: 'queue-full' | 'not-stored' };

/** What `get_handoff` hands over (companion `HandoffTake`) and its row id (the chat's card, `chat:handoff taken`). */
export interface TakenHandoff {
  readonly id: number;
  readonly title: string;
  readonly body: string;
  /** Epoch ms. */
  readonly createdAt: number;
  readonly tainted: boolean;
}

export interface HandoffListItem {
  readonly id: number;
  readonly title: string;
  readonly createdAt: number;
  readonly tainted: boolean;
  readonly status: HandoffStatus;
}

/** A fact's text compared for duplicates: trimmed, case-folded (locale-free), whitespace runs → one space. */
const factKey = (text: string): string => text.trim().toLowerCase().replace(/\s+/gu, ' ');

const moodValue = z.number().min(MOOD_RANGE.min).max(MOOD_RANGE.max);
/** A mood as given to `saveMoods` and as read back (the SELECT aliases `updated_at`). */
const moodSchema = z.object({ mood: moodValue, affinity: moodValue, updatedAt: z.int() });
const idSchema = z.string().regex(PACK_ID);
const rowId = z.int().min(1);
const stamp = z.int().min(0);
const tokenCount = z.int().min(0).max(AI_WORKER_LIMITS.tokensMax).nullable();
const taintSchema = z.array(taintSourceSchema).max(AI_WORKER_LIMITS.taintMax);
const messageFields = {
  conversationId: rowId,
  emotion: z.string().min(1).max(ANIM_NAME_MAX).nullable(),
  createdAt: stamp,
  inputTokens: tokenCount,
  outputTokens: tokenCount,
};
/** A message to store: the text cap is the role's (`USER_MESSAGE_MAX` typed, `SAY_MAX` said). */
const newMessageSchema = z.discriminatedUnion('role', [
  z.object({ ...messageFields, role: z.literal('user'), text: z.string().max(USER_MESSAGE_MAX), taint: taintSchema }),
  z.object({ ...messageFields, role: z.literal('assistant'), text: z.string().max(SAY_MAX), taint: taintSchema }),
]);
/**
 * A stored row (the SELECT aliases the columns), its text capped per role as on write; `taint` is parsed separately so
 * a bad one never hides the row.
 */
const messageRowSchema = z.discriminatedUnion('role', [
  z.object({
    ...messageFields,
    id: rowId,
    role: z.literal('user'),
    text: z.string().max(USER_MESSAGE_MAX),
    taint: z.string(),
  }),
  z.object({
    ...messageFields,
    id: rowId,
    role: z.literal('assistant'),
    text: z.string().max(SAY_MAX),
    taint: z.string(),
  }),
]);
const historyLimit = z.int().min(0).max(HISTORY_ROWS_MAX);
const factText = z.string().min(1).max(MEMORY_FACTS.textMax);
const factFields = {
  text: factText,
  source: z.enum(['user', 'model']),
  conversationId: rowId.nullable(),
  createdAt: stamp,
};
/** On write the text is cleaned before its bounds are checked (on read it is only bounded). */
const newFactSchema = z.object({ ...factFields, text: z.string().overwrite(cleanFactText).pipe(factText) });
/** An edit from the memory editor: the text cleaned before its bounds, as on `addMemoryFact`. */
const factEditSchema = z.object({ id: rowId, text: newFactSchema.shape.text, updatedAt: stamp });
const factGuardSchema = z.object({ source: factFields.source, createdAt: stamp }).strict();
/** A stored fact (the SELECT aliases the columns), its text capped as on write. */
const factRowSchema = z.object({ ...factFields, id: rowId, updatedAt: stamp });
const factLimit = z.int().min(0).max(MEMORY_FACTS.storedMax);
const measuredSchema = z.object({ replies: z.int().min(0), tokens: z.int().min(0) });
/** A local day (`core/clock.ts` `localDay`, whole days since 1970-01-01). */
const daySchema = z.int().min(0);
const stepTokens = z.int().min(0).max(AI_WORKER_LIMITS.tokensMax);
const usageStepSchema = z
  .object({
    day: daySchema,
    provider: z.enum(PRESET_IDS),
    model: z.string().min(1).max(AI_WORKER_LIMITS.modelIdMax),
    usage: z.object({
      inputTokens: stepTokens,
      cacheReadTokens: stepTokens,
      cacheWriteTokens: stepTokens,
      outputTokens: stepTokens,
      reasoningTokens: stepTokens,
    }),
    costMicroUsd: z.int().min(0),
  })
  .strict();
/** A stored row (the SELECT aliases the columns); sums are any safe integer ≥ 0. */
const sum = z.int().min(0);
const usageRowSchema = z.object({
  day: daySchema,
  provider: z.enum(PRESET_IDS),
  model: z.string().min(1).max(AI_WORKER_LIMITS.modelIdMax),
  requests: sum,
  input: sum,
  cacheRead: sum,
  cacheWrite: sum,
  output: sum,
  costMicroUsd: sum,
});

const handoffTitle = z.string().min(1).max(HANDOFF_TITLE_MAX);
const handoffBody = z.string().min(1).max(HANDOFF_BODY_MAX);
const newHandoffSchema = z.object({ title: handoffTitle, body: handoffBody, tainted: z.boolean() }).strict();
/** `tainted` as stored: INTEGER 0 / 1 (CHECK). */
const storedFlag = z.union([z.literal(0), z.literal(1)]).transform((flag) => flag === 1);
const takenRowSchema = z.object({
  id: rowId,
  title: handoffTitle,
  body: handoffBody,
  createdAt: stamp,
  tainted: storedFlag,
});
const handoffListRowSchema = z.object({
  id: rowId,
  title: handoffTitle,
  createdAt: stamp,
  tainted: storedFlag,
  status: z.enum(['ready', 'taken', 'withdrawn', 'expired']),
});

/** `messages.taint` as stored → `TaintSource[]`; undefined when it is not JSON of that shape. */
function parseTaint(stored: string): TaintSource[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(stored);
  } catch {
    return undefined;
  }
  const parsed = taintSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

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

export function openDb({ dir, log, now }: DbOptions): Db {
  const report: Report = (why) => {
    log(`[db] ${DB_FILE} ${why}`);
  };
  const path = join(dir, DB_FILE);
  let { db, state } = connect(path, now, report);
  /** Prepared once per connection, on the first write. */
  let upsert: StatementSync | undefined;
  let closed = false;

  /**
   * Runs `fn` in one transaction on a writable connection; its result, or undefined when nothing was written
   * (read-only, unavailable, or a failed write: logged once and shown in `persistence()`).
   */
  const write = <T>(fn: (writer: DatabaseSync) => T): T | undefined => {
    if (db === undefined || state === 'read-only') return undefined;
    const writer = db;
    try {
      let result: T | undefined;
      transaction(writer, () => {
        result = fn(writer);
      });
      if (state === 'write-failed') report('saved again');
      state = 'persistent';
      return result;
    } catch (error) {
      if (!writer.isOpen) {
        // `transaction` closed a connection it could not roll back; no retry this session (see CONTEXT).
        db = undefined;
        upsert = undefined;
        state = 'unavailable';
        report(`not saved (${errorCode(error)}) and not rolled back: closed, nothing is saved this session`);
        return undefined;
      }
      if (state !== 'write-failed') report(`not saved (${errorCode(error)})`);
      state = 'write-failed';
      return undefined;
    }
  };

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
      write((writer) => {
        upsert ??= writer.prepare(
          `INSERT INTO character_state (character_id, mood, affinity, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (character_id) DO UPDATE
           SET mood = excluded.mood, affinity = excluded.affinity, updated_at = excluded.updated_at`,
        );
        for (const [id, { mood, affinity, updatedAt }] of rows) upsert.run(id, mood, affinity, updatedAt);
      });
    },
    startConversation(characterId, startedAt) {
      if (closed) throw new Error('[db] startConversation after close');
      const parsedId = idSchema.safeParse(characterId);
      const parsedAt = stamp.safeParse(startedAt);
      if (!parsedId.success || !parsedAt.success) throw new TypeError('[db] a conversation outside the schema');
      return write((writer) =>
        rowId.parse(
          writer
            .prepare('INSERT INTO conversations (character_id, started_at) VALUES (?, ?) RETURNING id')
            .get(parsedId.data, parsedAt.data)?.['id'],
        ),
      );
    },
    addMessage(message) {
      if (closed) throw new Error('[db] addMessage after close');
      const parsed = newMessageSchema.safeParse(message);
      if (!parsed.success) throw new TypeError('[db] a message outside the schema');
      const m = parsed.data;
      const result = write((writer): AddMessageResult => {
        // Checked first so a stale id is its own answer, not a foreign-key failure logged as "not saved".
        if (writer.prepare('SELECT 1 FROM conversations WHERE id = ?').get(m.conversationId) === undefined) {
          return { ok: false, code: 'no-conversation' };
        }
        const id = rowId.parse(
          writer
            .prepare(
              `INSERT INTO messages
               (conversation_id, role, text, emotion, created_at, input_tokens, output_tokens, taint)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(
              m.conversationId,
              m.role,
              m.text,
              m.emotion,
              m.createdAt,
              m.inputTokens,
              m.outputTokens,
              // Always explicit: the column default is never relied on.
              JSON.stringify(m.taint),
            )?.['id'],
        );
        return { ok: true, id };
      });
      return result ?? { ok: false, code: 'not-stored' };
    },
    loadMessages(conversationId, limit) {
      if (closed) throw new Error('[db] loadMessages after close');
      const parsedId = rowId.safeParse(conversationId);
      const parsedLimit = historyLimit.safeParse(limit);
      if (!parsedId.success || !parsedLimit.success) throw new TypeError('[db] a history read outside the schema');
      if (db === undefined) return [];
      let rows: unknown[];
      try {
        rows = db
          .prepare(
            `SELECT * FROM (
               SELECT id, conversation_id AS conversationId, role, text, emotion, created_at AS createdAt,
                      input_tokens AS inputTokens, output_tokens AS outputTokens, taint
               FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
             ) ORDER BY id`,
          )
          .all(parsedId.data, parsedLimit.data);
      } catch (error) {
        report(`history not read (${errorCode(error)})`);
        return [];
      }
      const seen = { invalidRow: false, unreadableTaint: false };
      const messages = rows.flatMap((row): StoredMessage[] => {
        const parsed = messageRowSchema.safeParse(row);
        if (!parsed.success) {
          seen.invalidRow = true;
          return [];
        }
        let taint = parseTaint(parsed.data.taint);
        if (taint === undefined) {
          seen.unreadableTaint = true;
          taint = [...UNREADABLE_TAINT];
        }
        return [{ ...parsed.data, taint }];
      });
      if (seen.invalidRow) report('has an invalid messages row: skipped');
      if (seen.unreadableTaint) report('has an unreadable message taint: read as external');
      return messages;
    },
    addMemoryFact(fact) {
      if (closed) throw new Error('[db] addMemoryFact after close');
      const parsed = newFactSchema.safeParse(fact);
      if (!parsed.success) throw new TypeError('[db] a memory fact outside the schema');
      const f = parsed.data;
      const result = write((writer): AddFactResult => {
        const stored = writer.prepare('SELECT text FROM memory_facts').all();
        const key = factKey(f.text);
        if (stored.some((row) => typeof row['text'] === 'string' && factKey(row['text']) === key)) {
          return { ok: false, code: 'duplicate' };
        }
        if (stored.length >= MEMORY_FACTS.storedMax) return { ok: false, code: 'full' };
        if (
          f.conversationId !== null &&
          writer.prepare('SELECT 1 FROM conversations WHERE id = ?').get(f.conversationId) === undefined
        ) {
          return { ok: false, code: 'no-conversation' };
        }
        const id = rowId.parse(
          writer
            .prepare(
              `INSERT INTO memory_facts (text, created_at, updated_at, source, conversation_id)
               VALUES (?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(f.text, f.createdAt, f.createdAt, f.source, f.conversationId)?.['id'],
        );
        return { ok: true, id };
      });
      return result ?? { ok: false, code: 'not-stored' };
    },
    loadMemoryFacts(limit) {
      if (closed) throw new Error('[db] loadMemoryFacts after close');
      const parsedLimit = factLimit.safeParse(limit);
      if (!parsedLimit.success) throw new TypeError('[db] a memory read outside the schema');
      if (db === undefined) return [];
      let rows: unknown[];
      try {
        rows = db
          .prepare(
            `SELECT id, text, source, conversation_id AS conversationId, created_at AS createdAt,
                    updated_at AS updatedAt
             FROM memory_facts ORDER BY id DESC LIMIT ?`,
          )
          .all(parsedLimit.data);
      } catch (error) {
        report(`memory not read (${errorCode(error)})`);
        return [];
      }
      const seen = { invalidRow: false };
      const facts = rows.flatMap((row): StoredFact[] => {
        const parsed = factRowSchema.safeParse(row);
        if (parsed.success) return [parsed.data];
        seen.invalidRow = true;
        return [];
      });
      if (seen.invalidRow) report('has an invalid memory_facts row: skipped');
      return facts;
    },
    deleteMemoryFact(id, guard) {
      if (closed) throw new Error('[db] deleteMemoryFact after close');
      const parsedId = rowId.safeParse(id);
      const parsedGuard = factGuardSchema.optional().safeParse(guard);
      if (!parsedId.success || !parsedGuard.success) throw new TypeError('[db] a memory fact id outside the schema');
      const g = parsedGuard.data;
      const removed = write((writer) =>
        g === undefined
          ? writer.prepare('DELETE FROM memory_facts WHERE id = ?').run(parsedId.data).changes
          : writer
              .prepare(
                `DELETE FROM memory_facts
                 WHERE id = ? AND source = ? AND created_at = ? AND updated_at = created_at`,
              )
              .run(parsedId.data, g.source, g.createdAt).changes,
      );
      return removed !== undefined && Number(removed) > 0;
    },
    clearMemoryFacts() {
      if (closed) throw new Error('[db] clearMemoryFacts after close');
      const removed = write((writer) => writer.prepare('DELETE FROM memory_facts').run().changes);
      return removed === undefined ? undefined : Number(removed);
    },
    updateMemoryFact(id, text, updatedAt) {
      if (closed) throw new Error('[db] updateMemoryFact after close');
      const parsed = factEditSchema.safeParse({ id, text, updatedAt });
      if (!parsed.success) throw new TypeError('[db] a memory edit outside the schema');
      const e = parsed.data;
      const result = write((writer): UpdateFactResult => {
        const stored = writer.prepare('SELECT id, text FROM memory_facts').all();
        const own = stored.find((row) => row['id'] === e.id);
        if (own === undefined) return { ok: false, code: 'not-found' };
        // Saved unchanged: nothing to write (the fact keeps its source and stamp).
        if (own['text'] === e.text) return { ok: true };
        const key = factKey(e.text);
        if (
          stored.some((row) => row['id'] !== e.id && typeof row['text'] === 'string' && factKey(row['text']) === key)
        ) {
          return { ok: false, code: 'duplicate' };
        }
        writer
          .prepare("UPDATE memory_facts SET text = ?, source = 'user', updated_at = ? WHERE id = ?")
          .run(e.text, e.updatedAt, e.id);
        return { ok: true };
      });
      return result ?? { ok: false, code: 'not-stored' };
    },
    measuredReplies(fromMs) {
      if (closed) throw new Error('[db] measuredReplies after close');
      const from = stamp.safeParse(fromMs);
      if (!from.success) throw new TypeError('[db] a reply count outside the schema');
      if (db === undefined) return undefined;
      try {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS replies, COALESCE(SUM(input_tokens + COALESCE(output_tokens, 0)), 0) AS tokens
             FROM messages
             WHERE role = 'assistant' AND input_tokens IS NOT NULL AND created_at >= ?`,
          )
          .get(from.data);
        const parsed = measuredSchema.safeParse(row);
        return parsed.success ? parsed.data : undefined;
      } catch (error) {
        report(`replies not counted (${errorCode(error)})`);
        return undefined;
      }
    },
    addUsage(step) {
      if (closed) throw new Error('[db] addUsage after close');
      const parsed = usageStepSchema.safeParse(step);
      if (!parsed.success) throw new TypeError('[db] a usage step outside the schema');
      const { day, provider, model, usage: u, costMicroUsd } = parsed.data;
      const stored = write((writer) =>
        writer
          .prepare(
            `INSERT INTO usage_daily
             (day, provider, model, requests, input, cache_read, cache_write, output, cost_micro_usd)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT (day, provider, model) DO UPDATE SET
               requests = requests + 1,
               input = input + excluded.input,
               cache_read = cache_read + excluded.cache_read,
               cache_write = cache_write + excluded.cache_write,
               output = output + excluded.output,
               cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd`,
          )
          .run(
            day,
            provider,
            model,
            u.inputTokens,
            u.cacheReadTokens,
            u.cacheWriteTokens,
            u.outputTokens,
            costMicroUsd,
          ),
      );
      return stored !== undefined;
    },
    loadUsage(fromDay, toDay) {
      if (closed) throw new Error('[db] loadUsage after close');
      const from = daySchema.safeParse(fromDay);
      const to = daySchema.safeParse(toDay);
      if (!from.success || !to.success || to.data < from.data) {
        throw new TypeError('[db] a usage read outside the schema');
      }
      if (db === undefined) return undefined;
      let rows: unknown[];
      try {
        rows = db
          .prepare(
            `SELECT day, provider, model, requests, input, cache_read AS cacheRead, cache_write AS cacheWrite,
                    output, cost_micro_usd AS costMicroUsd
             FROM usage_daily WHERE day BETWEEN ? AND ? ORDER BY day, provider, model`,
          )
          .all(from.data, to.data);
      } catch (error) {
        report(`usage not read (${errorCode(error)})`);
        return undefined;
      }
      const seen = { invalidRow: false };
      const usage = rows.flatMap((row): UsageRow[] => {
        const parsed = usageRowSchema.safeParse(row);
        if (parsed.success) return [parsed.data];
        seen.invalidRow = true;
        return [];
      });
      if (seen.invalidRow) report('has an invalid usage_daily row: skipped');
      return usage;
    },
    handoffs: {
      insertReady(handoff, now) {
        if (closed) throw new Error('[db] insertReady after close');
        const parsed = newHandoffSchema.safeParse(handoff);
        const at = stamp.safeParse(now);
        if (!parsed.success || !at.success) throw new TypeError('[db] a handoff outside the schema');
        const h = parsed.data;
        const result = write((writer): InsertHandoffResult => {
          expireHandoffs(writer, at.data);
          const ready = writer.prepare("SELECT count(*) AS n FROM handoffs WHERE status = 'ready'").get()?.['n'];
          if (typeof ready !== 'number' || ready >= HANDOFF_QUEUE_MAX) return { ok: false, code: 'queue-full' };
          const id = rowId.parse(
            writer
              .prepare(
                `INSERT INTO handoffs (title, body, status, created_at, taken_at, tainted)
                 VALUES (?, ?, 'ready', ?, NULL, ?) RETURNING id`,
              )
              .get(h.title, h.body, at.data, h.tainted ? 1 : 0)?.['id'],
          );
          return { ok: true, id };
        });
        return result ?? { ok: false, code: 'not-stored' };
      },
      takeOldest(now) {
        if (closed) throw new Error('[db] takeOldest after close');
        const at = stamp.safeParse(now);
        if (!at.success) throw new TypeError('[db] a handoff take outside the schema');
        const row = write((writer) => {
          expireHandoffs(writer, at.data);
          // One statement picks and marks the row: a second caller (another connection) sees it taken.
          return writer
            .prepare(
              `UPDATE handoffs SET status = 'taken', taken_at = ?
               WHERE status = 'ready' AND id = (
                 SELECT id FROM handoffs WHERE status = 'ready' AND created_at > ?
                 ORDER BY created_at, id LIMIT 1
               )
               RETURNING id, title, body, created_at AS createdAt, tainted`,
            )
            .get(at.data, at.data - HANDOFF_TTL_MS);
        });
        if (row === undefined) return null;
        const parsed = takenRowSchema.safeParse(row);
        if (parsed.success) return parsed.data;
        report('has an invalid handoffs row: marked taken, not handed over');
        return null;
      },
      withdraw(id) {
        if (closed) throw new Error('[db] withdraw after close');
        const parsedId = rowId.safeParse(id);
        if (!parsedId.success) throw new TypeError('[db] a handoff id outside the schema');
        const changed = write(
          (writer) =>
            writer
              .prepare("UPDATE handoffs SET status = 'withdrawn' WHERE id = ? AND status = 'ready'")
              .run(parsedId.data).changes,
        );
        return changed !== undefined && Number(changed) > 0;
      },
      listForSettings(now) {
        if (closed) throw new Error('[db] listForSettings after close');
        const at = stamp.safeParse(now);
        if (!at.success) throw new TypeError('[db] a handoff list outside the schema');
        if (db === undefined) return [];
        let rows: unknown[];
        try {
          rows = db
            .prepare(
              `SELECT * FROM (
                 SELECT id, title, created_at AS createdAt, tainted,
                        CASE WHEN status = 'ready' AND created_at <= ? THEN 'expired' ELSE status END AS status
                 FROM handoffs
               ) ORDER BY status = 'ready' DESC, createdAt DESC, id DESC LIMIT ?`,
            )
            .all(at.data - HANDOFF_TTL_MS, HANDOFF_QUEUE_MAX);
        } catch (error) {
          report(`handoffs not read (${errorCode(error)})`);
          return [];
        }
        const seen = { invalidRow: false };
        const items = rows.flatMap((row): HandoffListItem[] => {
          const parsed = handoffListRowSchema.safeParse(row);
          if (parsed.success) return [parsed.data];
          seen.invalidRow = true;
          return [];
        });
        if (seen.invalidRow) report('has an invalid handoffs row: skipped');
        return items;
      },
    },
    close() {
      closed = true;
      upsert = undefined;
      if (db?.isOpen === true) db.close();
      db = undefined;
    },
  };
}

function connect(path: string, now: number, report: Report): Connection {
  let inspected: Inspected;
  try {
    inspected = inspect(path);
  } catch (error) {
    report(`cannot be opened (${errorCode(error)}): left as it is, nothing is saved this session`);
    return UNAVAILABLE;
  }
  switch (inspected.kind) {
    case 'newer':
      report(`is from a newer version (${String(inspected.version)} > ${String(DB_VERSION)}): opened read-only`);
      return { db: inspected.db, state: 'read-only' };
    case 'corrupt':
      report(`is corrupt (${inspected.why}): backing it up and starting a new database`);
      if (!backup(path, report) || !remove(path, ['', ...SIDECARS], report)) return UNAVAILABLE;
      return prepare(path, 0, now, report);
    case 'missing':
      // A `-wal` left without its main file belongs to no database: never let it meet the new one.
      if (!remove(path, SIDECARS, report)) return UNAVAILABLE;
      return prepare(path, 0, now, report);
    case 'known':
      return prepare(path, inspected.version, now, report);
  }
}

/**
 * Opens the file read-write (creating it when missing), migrates it from `from`, sets the journal pragmas, then prunes
 * old history (a failed prune is logged and skipped: the database stays usable).
 */
function prepare(path: string, from: number, now: number, report: Report): Connection {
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
    pruneOrSkip(db, now, report);
    return { db, state: 'persistent' };
  } catch (error) {
    if (db?.isOpen === true) db.close();
    report(`cannot be prepared (${errorCode(error)}): left as it is, nothing is saved this session`);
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
    // Its messages may quote structure, so only the verdict is kept.
    const sound = lstatSync(path).size <= QUICK_CHECK_FULL_MAX_BYTES ? checkAll(db) : checkSmallTables(db);
    db.close();
    if (!sound) return { kind: 'corrupt', why: 'quick_check failed' };
    return { kind: 'known', version };
  } catch (error) {
    if (db?.isOpen === true) db.close();
    const primary = primaryCode(error);
    if (primary !== undefined && CORRUPT_CODES.has(primary)) return { kind: 'corrupt', why: errorCode(error) };
    throw error;
  }
}

const checkPassed = (rows: readonly Record<string, unknown>[]): boolean =>
  rows.length === 1 && rows[0]?.['quick_check'] === 'ok';

/** Every page of the file (a small one). */
const checkAll = (db: DatabaseSync): boolean => checkPassed(db.prepare('PRAGMA quick_check(1)').all());

/** Only `BOUNDED_CHECK_TABLES` (with their indexes) that exist: bounded however long the history grows. */
function checkSmallTables(db: DatabaseSync): boolean {
  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row['name']),
  );
  // The names are constants (a pragma cannot take a bound parameter).
  return BOUNDED_CHECK_TABLES.filter((table) => present.has(table)).every((table) =>
    checkPassed(db.prepare(`PRAGMA quick_check(${table})`).all()),
  );
}

/**
 * `prune` in its own transaction. Skipped (logged) when it fails — damage in `messages` above the `quick_check` bound,
 * a lock — or when the newest stored message is later than `now`: the clock is behind what was stored, so it judges
 * no age (a clock ahead is not detectable here and is accepted: the cutoff is days wide).
 */
function pruneOrSkip(db: DatabaseSync, now: number, report: Report): void {
  try {
    const newest = db
      .prepare(
        `SELECT max(newest) AS newest FROM (
           SELECT max(created_at) AS newest FROM messages UNION ALL SELECT max(created_at) FROM handoffs
         )`,
      )
      .get()?.['newest'];
    if (typeof newest === 'number' && newest > now) {
      report('prune skipped (the clock is behind the newest stored row)');
      return;
    }
    transaction(db, () => {
      prune(db, now);
    });
  } catch (error) {
    // A prune whose ROLLBACK failed closed the connection (`transaction`): that is an open failure, not a skip.
    if (!db.isOpen) throw error;
    report(`prune skipped (${errorCode(error)})`);
  }
}

/**
 * Deletes messages created more than `HISTORY_KEEP_DAYS` before `now`, then conversations left without messages that
 * started before that cutoff (their facts keep the text, `conversation_id` → NULL), then handoffs (any status) created
 * more than `HANDOFF_KEEP_DAYS` before `now`. Facts and usage are never pruned.
 */
function prune(db: DatabaseSync, now: number): void {
  const cutoff = now - HISTORY_KEEP_DAYS * DAY_MS;
  db.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoff);
  db.prepare(
    `DELETE FROM conversations WHERE started_at < ?
     AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.conversation_id = conversations.id)`,
  ).run(cutoff);
  db.prepare('DELETE FROM handoffs WHERE created_at < ?').run(now - HANDOFF_KEEP_DAYS * DAY_MS);
}

/** Marks ready handoffs created `HANDOFF_TTL_MS` or more before `now` as `expired` (inside a write transaction). */
function expireHandoffs(db: DatabaseSync, now: number): void {
  db.prepare("UPDATE handoffs SET status = 'expired' WHERE status = 'ready' AND created_at <= ?").run(
    now - HANDOFF_TTL_MS,
  );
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
    report(`not backed up (${errorCode(error)}): left as it is, nothing is saved this session`);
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
    report(`not removed (${errorCode(error)}): nothing is saved this session`);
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
