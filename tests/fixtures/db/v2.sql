-- Pixmates DB schema version 2 (migration 002-chat, plan M2-10, D-43). Immutable once committed: the migration tests
-- start from it; a new schema version adds a new fixture (/db-migration). No personal data: invented text only.
-- Times are ms (the fixture's "now" is 1764460800000 = 2025-11-30T00:00:00Z); `usage_daily.day` = local days since
-- 1970-01-01. Message 4's taint is deliberately unreadable (read as `[external]`).
PRAGMA user_version = 2;
CREATE TABLE character_state (
  character_id TEXT PRIMARY KEY NOT NULL,
  mood REAL NOT NULL,
  affinity REAL NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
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
INSERT INTO character_state (character_id, mood, affinity, updated_at) VALUES
  ('pixmates.maid', 61.833333333333336, 2.718281828459045, 1764374400123);
INSERT INTO conversations (id, character_id, started_at) VALUES
  (1, 'pixmates.maid', 1764374400000),
  (2, 'pixmates.goth', 1764460000000);
INSERT INTO messages (id, conversation_id, role, text, emotion, created_at, input_tokens, output_tokens, taint) VALUES
  (1, 1, 'user', 'What is slow?', NULL, 1764374400000, NULL, NULL, '[]'),
  (2, 1, 'assistant', 'The browser uses most of the CPU.', 'happy', 1764374405000, 2100, 180, '[]'),
  (3, 2, 'user', 'Explain this error, please.', NULL, 1764460000000, NULL, NULL, '[{"kind":"external"}]'),
  (4, 2, 'assistant', 'A missing import.', 'neutral', 1764460004000, 2600, 220, '{not json');
INSERT INTO memory_facts (id, text, created_at, updated_at, source, conversation_id) VALUES
  (1, 'Prefers short answers.', 1764374405000, 1764374405000, 'model', 1),
  (2, 'Works in TypeScript.', 1764300000000, 1764300000000, 'user', NULL);
INSERT INTO usage_daily (day, provider, model, requests, input, cache_read, cache_write, output, cost_micro_usd) VALUES
  (20421, 'haiku', 'claude-haiku-5-5', 2, 4700, 1500, 1500, 400, 851);
