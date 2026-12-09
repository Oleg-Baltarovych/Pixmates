// Dev `--dev-handoff-seed` (D-50 Q7): the switch only with dev surfaces allowed, and the seeded draft made through the
// real draft store (`createHandoffDrafts`: checks, `disabled` while the MCP server is off) once per chat open after the
// page loaded, arriving at the chat page as a normal, untainted draft card.
import { describe, expect, it, vi } from 'vitest';
import { createHandoffDrafts } from '../../../src/main/companion/handoffs.ts';
import { handoffEventOf } from '../../../src/main/chat/controller.ts';
import { createHandoffSeeder, HANDOFF_SEED_TEXT, handoffSeedOn } from '../../../src/main/dev/handoff-seed.ts';
import type { Locale } from '../../../src/main/i18n.ts';
import { emptyView, reduce, type ChatView } from '../../../src/renderer/chat/view.ts';

describe('--dev-handoff-seed switch', () => {
  it('is on only with the exact flag and dev surfaces allowed', () => {
    expect(handoffSeedOn(['electron', '.', '--dev-handoff-seed'], true)).toBe(true);
    expect(handoffSeedOn(['electron', '.', '--dev-handoff-seed'], false)).toBe(false);
    expect(handoffSeedOn(['electron', '.'], true)).toBe(false);
    expect(handoffSeedOn(['electron', '.', '--dev-handoff-seed=1'], true)).toBe(false);
  });
});

function setup(options: { enabled?: boolean; locale?: Locale; conversation?: number | null } = {}) {
  let view: ChatView = emptyView();
  const stored: unknown[] = [];
  let ids = 0;
  const drafts = createHandoffDrafts({
    store: {
      insertReady: (handoff) => {
        stored.push(handoff);
        return { ok: true, id: 7 };
      },
    },
    enabled: () => options.enabled ?? true,
    now: () => Date.UTC(2026, 11, 9, 10, 0),
    newId: () => `d${String(++ids)}`,
    // What main does with a draft event: `chat:handoff` to the page, reduced by the page's view.
    onEvent: (event) => {
      view = reduce(view, { type: 'handoff', event: handoffEventOf(event) });
    },
    log: () => undefined,
  });
  const log = vi.fn<(line: string) => void>();
  const seeder = createHandoffSeeder({
    drafts,
    conversation: () => options.conversation,
    locale: () => options.locale ?? 'uk',
    log,
  });
  return { seeder, drafts, stored, log, view: () => view };
}

describe('seeded draft', () => {
  it('goes into the real draft store after the page loads and shows as a normal draft card', () => {
    const h = setup({ conversation: 4 });
    h.seeder.windowCreated();
    h.seeder.chatShown();
    expect(h.view().handoffs).toEqual([]); // the page has not loaded: nothing to show it yet
    h.seeder.pageLoaded();
    const cards = h.view().handoffs;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ ...HANDOFF_SEED_TEXT.uk, tainted: false, state: { kind: 'draft' } });
    expect(h.drafts.list(4)).toHaveLength(1);
    expect(h.stored).toEqual([]); // only the user's transfer stores it
  });

  it('one draft per open; a loaded page gets it at once; en text for an en locale; null before any turn', () => {
    const h = setup({ locale: 'en' });
    h.seeder.windowCreated();
    h.seeder.pageLoaded();
    expect(h.view().handoffs).toEqual([]);
    h.seeder.chatShown();
    h.seeder.chatShown();
    expect(h.view().handoffs.map((card) => card.title)).toEqual([
      HANDOFF_SEED_TEXT.en.title,
      HANDOFF_SEED_TEXT.en.title,
    ]);
    expect(h.drafts.list(null)).toHaveLength(2);
  });

  it('is transferred like any draft', () => {
    const h = setup({ conversation: 4 });
    h.seeder.pageLoaded();
    h.seeder.chatShown();
    const draftId = h.drafts.list(4)[0]?.draftId ?? '';
    expect(h.drafts.transfer(draftId, { title: 'Edited', body: 'Edited body.' })).toEqual({ ok: true, handoffId: 7 });
    expect(h.stored).toEqual([{ title: 'Edited', body: 'Edited body.', tainted: false }]);
  });

  it('is refused like a model draft while the MCP server is off: no card, a fixed log line', () => {
    const h = setup({ enabled: false });
    h.seeder.pageLoaded();
    h.seeder.chatShown();
    expect(h.view().handoffs).toEqual([]);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('refused (disabled)'));
  });
});
