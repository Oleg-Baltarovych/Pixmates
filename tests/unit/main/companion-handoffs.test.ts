// M4-15 (SPEC §7, plan M4 Design → Main `handoffs.ts`): handoff drafts live only in main's memory; only the user's
// transfer stores a `ready` row. Checked: the text schema and the secret check at drafting and again at transfer (the
// user may have edited it), `tainted` kept through edits, the queue's refusals passed on, `disabled` while the MCP
// server is off, cancel, per-conversation lists and drops, the draft cap and the TTL (also a clock stepped back), and
// the events the chat gets. Titles and bodies never reach a log line.
import { describe, expect, it, vi } from 'vitest';
import { HANDOFF_BODY_MAX, HANDOFF_DRAFTS_MAX, HANDOFF_TTL_MS } from '../../../src/content/dev.ts';
import { createHandoffDrafts, type DraftEvent } from '../../../src/main/companion/handoffs.ts';
import type { InsertHandoffResult, NewHandoff } from '../../../src/main/storage/db.ts';

const NOW = Date.UTC(2026, 11, 7, 10, 0);
const TASK = { title: 'Fix the lint step', body: 'Run `pnpm lint` and fix `no-unused-vars` in src/a.ts.' };

function setup() {
  const state = { now: NOW, enabled: true, result: { ok: true, id: 41 } as InsertHandoffResult, throws: false };
  const stored: { handoff: NewHandoff; now: number }[] = [];
  const events: DraftEvent[] = [];
  const log = vi.fn<(line: string) => void>();
  let ids = 0;
  const drafts = createHandoffDrafts({
    store: {
      insertReady: (handoff, now) => {
        if (state.throws) throw new TypeError(`[db] a handoff outside the schema: ${handoff.body}`);
        stored.push({ handoff, now });
        return state.result;
      },
    },
    enabled: () => state.enabled,
    now: () => state.now,
    newId: () => `d${String(++ids)}`,
    onEvent: (event) => events.push(event),
    log,
  });
  const draft = (
    over: Partial<{ conversationId: number | null; tainted: boolean; title: string; body: string }> = {},
  ) => drafts.create({ conversationId: 3, tainted: false, ...TASK, ...over });
  return { drafts, state, stored, events, log, draft };
}

describe('drafting', () => {
  it('a checked draft lives in memory only and is announced as a card', () => {
    const h = setup();
    expect(h.draft({ tainted: true })).toEqual({ ok: true, draftId: 'd1' });
    expect(h.stored).toEqual([]);
    const card = { draftId: 'd1', conversationId: 3, ...TASK, tainted: true, createdAt: NOW };
    expect(h.events).toEqual([{ kind: 'draft', draft: card }]);
    expect(h.drafts.list(3)).toEqual([card]);
    expect(h.drafts.list(4)).toEqual([]);
  });

  it('text is cleaned by the tool schema (invisible characters gone, edges trimmed)', () => {
    const h = setup();
    h.draft({ title: '  Fix​ it  ', body: '\n\nDo it.\n\n' });
    expect(h.drafts.list(3)[0]).toMatchObject({ title: 'Fix it', body: 'Do it.' });
  });

  it.each([
    ['a secret-like body', { body: 'use the key sk-ant-api03-abcdefghijklmnop' }, 'secret'],
    ['a secret-like title', { title: 'password: hunter22' }, 'secret'],
    ['an empty title', { title: '   ' }, 'invalid'],
    ['a body over the cap', { body: 'x'.repeat(HANDOFF_BODY_MAX + 1) }, 'invalid'],
  ] as const)('%s is refused (%s); nothing is held or announced', (_name, over, code) => {
    const h = setup();
    expect(h.draft(over)).toEqual({ ok: false, code });
    expect(h.drafts.list(3)).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('is refused while the MCP server is off (Claude Code could not take it)', () => {
    const h = setup();
    h.state.enabled = false;
    expect(h.draft()).toEqual({ ok: false, code: 'disabled' });
    expect(h.events).toEqual([]);
  });

  it(`holds at most HANDOFF_DRAFTS_MAX (${String(HANDOFF_DRAFTS_MAX)}) drafts: the oldest expires past it`, () => {
    const h = setup();
    for (let i = 0; i <= HANDOFF_DRAFTS_MAX; i += 1) h.draft({ conversationId: i % 2 });
    const expired = h.events.filter((e) => e.kind === 'expired');
    expect(expired).toEqual([{ kind: 'expired', draftId: 'd1' }]);
    expect([...h.drafts.list(0), ...h.drafts.list(1)]).toHaveLength(HANDOFF_DRAFTS_MAX);
  });
});

describe('transfer («Передати»)', () => {
  it('stores the edited text as ready with the draft’s taint, drops the draft and announces ready', () => {
    const h = setup();
    h.draft({ tainted: true });
    h.state.now = NOW + 5_000;
    const edited = { title: 'Fix lint', body: 'Only src/a.ts.' };
    expect(h.drafts.transfer('d1', edited)).toEqual({ ok: true, handoffId: 41 });
    expect(h.stored).toEqual([{ handoff: { ...edited, tainted: true }, now: NOW + 5_000 }]);
    expect(h.events.at(-1)).toEqual({ kind: 'ready', draftId: 'd1', handoffId: 41 });
    expect(h.drafts.list(3)).toEqual([]);
    expect(h.drafts.transfer('d1', edited)).toEqual({ ok: false, code: 'unknown-draft' });
    expect(h.stored).toHaveLength(1);
  });

  it.each([
    ['a secret the user typed in', { body: 'token = ghp_abcdefghijklmnopqrstuvwxyz' }, 'secret'],
    ['an emptied title', { title: '' }, 'invalid'],
  ] as const)('%s is refused (%s) and the draft stays', (_name, over, code) => {
    const h = setup();
    h.draft();
    expect(h.drafts.transfer('d1', { ...TASK, ...over })).toEqual({ ok: false, code });
    expect(h.stored).toEqual([]);
    expect(h.drafts.list(3)).toHaveLength(1);
  });

  it('passes the queue’s refusals on and keeps the draft (queue-full, not-stored)', () => {
    const h = setup();
    h.draft();
    for (const code of ['queue-full', 'not-stored'] as const) {
      h.state.result = { ok: false, code };
      expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: false, code });
    }
    expect(h.drafts.list(3)).toHaveLength(1);
  });

  it('a store that throws is not-stored, logged by error name only (never the text)', () => {
    const h = setup();
    h.draft();
    h.state.throws = true;
    expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: false, code: 'not-stored' });
    expect(h.log.mock.calls).toEqual([['[handoff] not stored (TypeError)']]);
  });

  it('is refused while the MCP server is off; the draft stays for later', () => {
    const h = setup();
    h.draft();
    h.state.enabled = false;
    expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: false, code: 'disabled' });
    h.state.enabled = true;
    expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: true, handoffId: 41 });
  });
});

describe('cancel, conversations, expiry', () => {
  it('cancel drops the draft and announces it once; an unknown id is false', () => {
    const h = setup();
    h.draft();
    expect(h.drafts.cancel('d1')).toBe(true);
    expect(h.drafts.cancel('d1')).toBe(false);
    expect(h.events.filter((e) => e.kind === 'cancelled')).toEqual([{ kind: 'cancelled', draftId: 'd1' }]);
    expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: false, code: 'unknown-draft' });
  });

  it('dropConversation cancels only that conversation’s drafts', () => {
    const h = setup();
    h.draft({ conversationId: 3 });
    h.draft({ conversationId: 4 });
    h.draft({ conversationId: null });
    h.drafts.dropConversation(3);
    expect(h.drafts.list(3)).toEqual([]);
    expect(h.drafts.list(4)).toHaveLength(1);
    expect(h.drafts.list(null)).toHaveLength(1);
    expect(h.events.filter((e) => e.kind === 'cancelled')).toEqual([{ kind: 'cancelled', draftId: 'd1' }]);
  });

  it('a draft expires HANDOFF_TTL_MS after drafting, or when the clock steps back before it', () => {
    const h = setup();
    h.draft();
    h.state.now = NOW + HANDOFF_TTL_MS - 1;
    expect(h.drafts.list(3)).toHaveLength(1);
    h.state.now = NOW + HANDOFF_TTL_MS;
    expect(h.drafts.transfer('d1', TASK)).toEqual({ ok: false, code: 'unknown-draft' });
    expect(h.events.at(-1)).toEqual({ kind: 'expired', draftId: 'd1' });
    h.draft();
    h.state.now -= 1;
    expect(h.drafts.list(3)).toEqual([]);
  });

  it('clear (quit) drops everything without events', () => {
    const h = setup();
    h.draft();
    const before = h.events.length;
    h.drafts.clear();
    expect(h.drafts.list(3)).toEqual([]);
    expect(h.events).toHaveLength(before);
  });
});
