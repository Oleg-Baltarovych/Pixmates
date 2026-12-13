// M4-17: `companion/notices.ts` fills the core's `Notice` with text — the character's line (plain fallback only with no character), the CI run's names from the watcher, the agent's held words taken once — and
// shows nothing while `dev.notices` is off (the held text is still taken so it never lingers).
import { describe, expect, it, vi } from 'vitest';
import type { RunId } from '../../../src/core/dev/signals.ts';
import { createNotices, type NoticesDeps } from '../../../src/main/companion/notices.ts';
import { createPendingQuotes } from '../../../src/main/companion/pending-quotes.ts';
import { createTranslator, type MessageKey, type MessageValues } from '../../../src/i18n/translator.ts';

const t = createTranslator('uk');
// Test stand-ins for run ids the CI tracker would mint (the brand only marks where a real id comes from).
const RUN = 47_000_000_123 as RunId;
const OTHER_RUN = 5 as RunId;

function rig(over: Partial<NoticesDeps> = {}, withCi = true) {
  const quotes = createPendingQuotes();
  const shown: { id: string; notice: unknown }[] = [];
  const log = vi.fn();
  let enabled = true;
  let n = 0;
  const notices = createNotices({
    enabled: () => enabled,
    active: () => 'pixmates.maid',
    translate: (key: MessageKey, values?: MessageValues) => t(key, values),
    ...(withCi
      ? { ciNames: (runId: RunId) => (runId === RUN ? { workflow: 'CI', job: 'check', step: 'pnpm test' } : null) }
      : {}),
    quotes,
    show: (id, notice) => shown.push({ id, notice }),
    newId: () => `n${String(++n)}`,
    log,
    ...over,
  });
  return {
    notices,
    quotes,
    shown,
    log,
    off: () => {
      enabled = false;
    },
  };
}

describe('notices: each kind’s payload', () => {
  it('line: the character’s own `line.<id>.<moment>`', () => {
    const r = rig();
    r.notices.notice({ kind: 'line', moment: 'ciGreen' });
    r.notices.notice({ kind: 'line', moment: 'helpers' });
    expect(r.shown.map((s) => s.notice)).toEqual([
      { kind: 'line', say: t('line.maid.ciGreen') },
      { kind: 'line', say: t('line.maid.helpers') },
    ]);
  });

  it('ci-red: the line names the job when the watcher holds the run, else the unnamed line', () => {
    const r = rig();
    r.notices.notice({ kind: 'ci-red', runId: RUN });
    r.notices.notice({ kind: 'ci-red', runId: OTHER_RUN });
    expect(r.shown.map((s) => s.notice)).toEqual([
      {
        kind: 'ci-red',
        say: t('line.maid.ciRedNamed', { job: 'check' }),
        workflow: 'CI',
        job: 'check',
        step: 'pnpm test',
      },
      { kind: 'ci-red', say: t('line.maid.ciRed'), workflow: null, job: null, step: null },
    ]);
    expect(t('line.maid.ciRedNamed', { job: 'check' })).toContain('check');
  });

  it('ci-red: a hostile job name stays inside the line as plain text (no placeholder re-expansion)', () => {
    const hostile = '{{job}} $t(chat.ci.none) <b>';
    const r = rig({ ciNames: () => ({ workflow: 'CI', job: hostile, step: null }) });
    r.notices.notice({ kind: 'ci-red', runId: RUN });
    expect(r.shown[0]?.notice).toMatchObject({ say: t('line.maid.ciRedNamed', { job: hostile }) });
    expect(JSON.stringify(r.shown[0]?.notice)).toContain(hostile);
  });

  it('ci-red without a watcher: unnamed', () => {
    const r = rig({}, false);
    r.notices.notice({ kind: 'ci-red', runId: RUN });
    expect(r.shown[0]?.notice).toEqual({
      kind: 'ci-red',
      say: t('line.maid.ciRed'),
      workflow: null,
      job: null,
      step: null,
    });
  });

  it('quote / notify / handoff-taken: the held text, each taken once', () => {
    const r = rig();
    r.quotes.hold('quote', 'Тести зелені.');
    r.quotes.hold('notify', 'Потрібен дозвіл');
    r.quotes.hold('handoff-taken', 'Дописати тести');
    r.notices.notice({ kind: 'quote' });
    r.notices.notice({ kind: 'notify', level: 'error' });
    r.notices.notice({ kind: 'handoff-taken' });
    expect(r.shown.map((s) => s.notice)).toEqual([
      { kind: 'quote', text: 'Тести зелені.' },
      { kind: 'notify', level: 'error', title: 'Потрібен дозвіл' },
      { kind: 'handoff-taken', say: t('line.maid.handoffTaken'), title: 'Дописати тести' },
    ]);
    // Taken: a second notice of the same kinds has no text, so nothing is shown (logged without the text).
    r.notices.notice({ kind: 'quote' });
    r.notices.notice({ kind: 'notify', level: 'info' });
    r.notices.notice({ kind: 'handoff-taken' });
    expect(r.shown).toHaveLength(3);
    expect(r.log).toHaveBeenCalledTimes(3);
    expect(r.log.mock.calls.flat().join('\n')).not.toContain('Тести');
  });
});

describe('notices: dev.notices off', () => {
  it('shows nothing, and still takes the held text (it never lingers for a later notice)', () => {
    const r = rig();
    r.off();
    r.quotes.hold('quote', 'Старе');
    r.notices.notice({ kind: 'quote' });
    r.notices.notice({ kind: 'line', moment: 'ciGreen' });
    r.notices.notice({ kind: 'ci-red', runId: RUN });
    expect(r.shown).toEqual([]);
    expect(r.quotes.take('quote')).toBeNull();
  });
});

describe('notices: no built-in character', () => {
  it('a line still has its fallback text; ci-red and handoff-taken have no say', () => {
    const r = rig({ active: () => undefined });
    r.notices.notice({ kind: 'line', moment: 'helpers' });
    r.notices.notice({ kind: 'ci-red', runId: RUN });
    r.quotes.hold('handoff-taken', 'Дописати тести');
    r.notices.notice({ kind: 'handoff-taken' });
    expect(r.shown.map((s) => s.notice)).toEqual([
      { kind: 'line', say: t('chat.notice.line.helpers') },
      { kind: 'ci-red', say: null, workflow: 'CI', job: 'check', step: 'pnpm test' },
      { kind: 'handoff-taken', say: null, title: 'Дописати тести' },
    ]);
  });
});

describe('notices: the first-run welcome (M-DIST MD-07)', () => {
  it('shows the character’s `line.<id>.welcome`', () => {
    const r = rig();
    r.notices.notice({ kind: 'welcome' });
    expect(r.shown).toEqual([{ id: 'n1', notice: { kind: 'welcome', say: t('line.maid.welcome') } }]);
  });

  it('is not gated by the dev `notices` switch', () => {
    const r = rig();
    r.off();
    r.notices.notice({ kind: 'welcome' });
    r.notices.notice({ kind: 'line', moment: 'ciGreen' });
    expect(r.shown.map((s) => s.notice)).toEqual([{ kind: 'welcome', say: t('line.maid.welcome') }]);
  });

  it('nothing without a built-in character on stage (no line to say), logged', () => {
    const r = rig({ active: () => undefined });
    r.notices.notice({ kind: 'welcome' });
    expect(r.shown).toEqual([]);
    expect(r.log).toHaveBeenCalledWith('[companion] notice welcome: no line');
  });
});
