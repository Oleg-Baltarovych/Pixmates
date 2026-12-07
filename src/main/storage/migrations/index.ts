// The numbered migrations of `pixmates.db`, oldest first (/db-migration). Version N is `PRAGMA user_version` N after
// migration N; each runs in its own transaction with its version bump. Fixtures: `tests/fixtures/db/vN.sql`.
import { characterState } from './001-character-state.ts';
import { chat } from './002-chat.ts';
import { handoffs } from './003-handoffs.ts';

export interface Migration {
  /** `PRAGMA user_version` once this migration is applied: 1, 2, … without gaps. */
  readonly version: number;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [characterState, chat, handoffs];
