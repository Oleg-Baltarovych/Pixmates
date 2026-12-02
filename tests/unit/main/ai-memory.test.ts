// M2-15 (SPEC §6.5: 3–7 facts about the user in the request context): main picks the memory facts that go into a
// prompt from `loadMemoryFacts` — the newest `MEMORY_FACTS.max`, each cleaned and capped at `MEMORY_FACTS.textMax`
// again on read (a hand-edited row cannot grow a prompt). The prompt puts them into one `memory` data block.
import { describe, expect, it } from 'vitest';
import { MEMORY_FACTS } from '../../../src/content/ai.ts';
import { selectMemoryFacts } from '../../../src/main/ai-host/memory.ts';
import type { StoredFact } from '../../../src/main/storage/db.ts';

/** A zero-width space (invisible). */
const ZWSP = String.fromCharCode(0x200b);

const fact = (id: number, text: string): StoredFact => ({
  id,
  text,
  source: 'model',
  conversationId: null,
  createdAt: id,
  updatedAt: id,
});

/** A fake memory holding `facts` newest first, as `loadMemoryFacts` returns them; records the limits asked for. */
function memoryOf(facts: readonly StoredFact[]) {
  const limits: number[] = [];
  return {
    limits,
    loadMemoryFacts(limit: number): readonly StoredFact[] {
      limits.push(limit);
      return facts.slice(0, limit);
    },
  };
}

describe('selectMemoryFacts', () => {
  it('asks for the newest MEMORY_FACTS.max and returns them newest first', () => {
    const facts = Array.from({ length: 20 }, (_, i) => fact(20 - i, `fact ${String(20 - i)}`));
    const memory = memoryOf(facts);
    const picked = selectMemoryFacts(memory);
    expect(memory.limits).toEqual([MEMORY_FACTS.max]);
    expect(picked).toEqual(facts.slice(0, MEMORY_FACTS.max).map((f) => f.text));
  });

  it('fewer facts than MEMORY_FACTS.min are all used; none → empty', () => {
    expect(selectMemoryFacts(memoryOf([fact(2, 'b'), fact(1, 'a')]))).toEqual(['b', 'a']);
    expect(selectMemoryFacts(memoryOf([]))).toEqual([]);
  });

  it('caps each fact at MEMORY_FACTS.textMax on read', () => {
    const [picked] = selectMemoryFacts(memoryOf([fact(1, 'x'.repeat(MEMORY_FACTS.textMax * 3))]));
    expect(picked).toHaveLength(MEMORY_FACTS.textMax);
  });

  it('folds line breaks and invisible characters so one fact stays one line; drops empty ones', () => {
    const picked = selectMemoryFacts(memoryOf([fact(3, `a\nb${ZWSP} c`), fact(2, ` ${ZWSP} `), fact(1, 'ok')]));
    expect(picked).toEqual(['a b c', 'ok']);
  });
});
