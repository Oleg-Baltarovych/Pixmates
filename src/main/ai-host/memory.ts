// Memory facts for a prompt (SPEC §6.5: 3–7 facts about the user in the request context; plan M2-15). The newest
// `MEMORY_FACTS.max` facts, each cleaned (`cleanFactText`: one line, no invisible characters) and capped at
// `MEMORY_FACTS.textMax` again on read, so a hand-edited row cannot grow a prompt or break the one-fact-per-line
// block. Fewer stored than `MEMORY_FACTS.min` → all of them. The prompt puts them into one `memory` data block
// (`main/ai/prompt.ts`): the text is the user's (or a model's note) and untrusted.
import { MEMORY_FACTS } from '../../content/ai.ts';
import { cleanFactText, cutText } from '../../shared/text.ts';
import type { Db } from '../storage/db.ts';

/** The facts for the next prompt, newest first. A memory that cannot be read gives none (`loadMemoryFacts`). */
export function selectMemoryFacts(memory: Pick<Db, 'loadMemoryFacts'>): string[] {
  return memory
    .loadMemoryFacts(MEMORY_FACTS.max)
    .map((fact) => cutText(cleanFactText(fact.text), MEMORY_FACTS.textMax).trimEnd())
    .filter((text) => text.length > 0);
}
