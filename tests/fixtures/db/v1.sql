-- Pixmates DB schema version 1 (migration 001-character-state, plan M1-19, SPEC §4.5). Immutable once committed:
-- the migration tests start from it; a new schema version adds a new fixture (/db-migration). No personal data.
-- Values are unrounded as the core emits them: REAL mood/affinity, INTEGER `updated_at` = the core's stamp (ms).
PRAGMA user_version = 1;
CREATE TABLE character_state (
  character_id TEXT PRIMARY KEY NOT NULL,
  mood REAL NOT NULL,
  affinity REAL NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
INSERT INTO character_state (character_id, mood, affinity, updated_at) VALUES
  ('pixmates.maid', 61.833333333333336, 2.718281828459045, 1764374400123),
  ('pixmates.goth', 50, 0, 1764288000000),
  ('pixmates.vampire', 99.99999999999999, 0.1, 1764201600001);
