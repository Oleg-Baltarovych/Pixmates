// Migration 002 (plan M2-10, Design → DB, D-43): chat history, memory facts and daily usage. Forward-only and frozen
// once released: a change is a new migration (/db-migration). STRICT tables, plain CREATE (see 001).
// - `conversations` / `messages`: the history keeps only the user's text and the assistant's `say` (`role` CHECK);
//   tool results and the clipboard attachment are never stored or replayed. `taint` = JSON `TaintSource[]` of the
//   message's turn (D-43, `'[]'` = clean); `db.ts` zod-checks it on read and treats an unreadable value as
//   `[external]`. A message goes with its conversation (`ON DELETE CASCADE`). Pruned after `HISTORY_KEEP_DAYS` (`db.ts`).
// - `memory_facts`: the trace of a fact = `source` (`user` | `model`) + the conversation it came from (`NULL` when
//   typed in settings or once that conversation is pruned: `ON DELETE SET NULL`). Facts are never pruned.
// - `usage_daily`: one row per local day (`core/clock.ts` `localDay`, whole days) × preset id (`PRESET_IDS`) × model
//   id; token counts as `shared/cost.ts` reports them (input incl. cached; output incl. reasoning), cost in micro-USD.
// Ranges and text lengths are content (`content/ai.ts`) and checked by `db.ts`, not by CHECK constraints.
import type { Migration } from './index.ts';

export const chat: Migration = {
  version: 2,
  sql: `
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY,
      character_id TEXT NOT NULL,
      started_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      text TEXT NOT NULL,
      emotion TEXT,
      created_at INTEGER NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      taint TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    CREATE INDEX messages_conversation ON messages (conversation_id, id);
    CREATE INDEX messages_created_at ON messages (created_at);
    CREATE TABLE memory_facts (
      id INTEGER PRIMARY KEY,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('user', 'model')),
      conversation_id INTEGER REFERENCES conversations (id) ON DELETE SET NULL
    ) STRICT;
    CREATE INDEX memory_facts_conversation ON memory_facts (conversation_id);
    CREATE TABLE usage_daily (
      day INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      input INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      cost_micro_usd INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, provider, model)
    ) STRICT, WITHOUT ROWID;
  `,
};
