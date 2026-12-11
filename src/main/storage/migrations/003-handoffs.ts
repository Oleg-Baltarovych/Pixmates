// Migration 003 (plan M4-12, SPEC §7, D-50): the handoff queue Claude Code takes from through MCP `get_handoff`.
// Forward-only and frozen once released: a change is a new migration (/db-migration). STRICT, plain CREATE (see 001).
// Only transferred handoffs are stored (`ready`); drafts live in main's memory and never reach this table, so an
// untransferred draft cannot be taken by construction. `status`: `ready` → `taken` (once, `taken_at` set) |
// `withdrawn` (the user) | `expired` (marked at read after `HANDOFF_TTL_MS`). `tainted` = drafted after external data
// entered the conversation (SPEC §7 `drafted_after_external_data`). Rows go after `HANDOFF_KEEP_DAYS` (pruned at open).
// The length CHECKs are a backstop at the caps of `content/dev.ts` at the time of writing (`HANDOFF_TITLE_MAX` 120,
// `HANDOFF_BODY_MAX` 4 000): literals, never interpolated, so the schema stays frozen if content changes; `db.ts`
// validates against the content caps first and a test keeps them within these bounds.
import type { Migration } from './index.ts';

export const handoffs: Migration = {
  version: 3,
  sql: `
    CREATE TABLE handoffs (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
      status TEXT NOT NULL CHECK (status IN ('ready', 'taken', 'withdrawn', 'expired')),
      created_at INTEGER NOT NULL,
      taken_at INTEGER,
      tainted INTEGER NOT NULL CHECK (tainted IN (0, 1))
    ) STRICT;
    CREATE INDEX handoffs_status_created ON handoffs (status, created_at, id);
  `,
};
