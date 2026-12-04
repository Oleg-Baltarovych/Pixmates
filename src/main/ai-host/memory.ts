// Memory facts for a prompt (SPEC §6.5: 3–7 facts about the user in the request context; plan M2-15). The newest
// `MEMORY_FACTS.max` facts, each cleaned (`cleanFactText`: one line, no invisible characters), so a hand-edited row
// cannot break the one-fact-per-line block. The `MEMORY_FACTS.textMax` cap is `loadMemoryFacts`'s (an over-cap row is
// skipped there). Up to `MEMORY_FACTS.max` stored facts are all used. The prompt puts them into one `memory` data block
// (`main/ai/prompt.ts`), which keeps only whole facts that fit it: the text is the user's (or a model's note) and
// untrusted.
import { MEMORY_FACTS } from '../../content/ai.ts';
import { cleanFactText } from '../../shared/text.ts';
import type { Db } from '../storage/db.ts';

/** The facts for the next prompt, newest first. A memory that cannot be read gives none (`loadMemoryFacts`). */
export function selectMemoryFacts(memory: Pick<Db, 'loadMemoryFacts'>): string[] {
  return memory
    .loadMemoryFacts(MEMORY_FACTS.max)
    .map((fact) => cleanFactText(fact.text))
    .filter((text) => text.length > 0);
}
