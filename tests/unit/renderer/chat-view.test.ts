// The chat bubble's view reducer (plan M2-21, ADR 017): the page's state is driven only by `chat:state` and
// `chat:stream` plus the user's own actions; it decides nothing main owns (whether a turn runs, what is stored).
import { describe, expect, it } from 'vitest';
import {
  canSend,
  canSendChip,
  canSendCi,
  ciChipTemplate,
  emptyView,
  heldForDisclosure,
  reduce,
  runningTurn,
  type ChatView,
  type ViewEvent,
} from '../../../src/renderer/chat/view.ts';
import type { ChatState, PayloadOf } from '../../../src/shared/ipc.ts';

type Stream = PayloadOf<'chat:stream'>;

const state = (over: Partial<ChatState> = {}): ChatState => ({
  status: { kind: 'enabled', disclosure: { kind: 'none' } },
  characterKey: 'pixmates.maid',
  nameKey: 'character.maid.name',
  side: 'right',
  opaque: false,
  locale: 'uk',
  ciFailure: false,
  mode: 'chat',
  history: [],
  ...over,
});

const run = (events: readonly ViewEvent[], from: ChatView = emptyView()): ChatView => events.reduce(reduce, from);
const stream = (payload: Stream): ViewEvent => ({ type: 'stream', payload });
const ready: ViewEvent = { type: 'state', state: state() };
const sent = (requestId: string, text = 'hi'): ViewEvent => ({
  type: 'sent',
  requestId,
  prompt: { kind: 'text', text },
});

describe('chat view: a turn from the page', () => {
  it('sending clears the draft and adds a pending turn; send is blocked while it runs', () => {
    const view = run([ready, { type: 'draft', text: 'hi' }, sent('r1')]);
    expect(view.draft).toBe('');
    expect(view.turns).toEqual([expect.objectContaining({ requestId: 'r1', status: { kind: 'sending' } })]);
    expect(runningTurn(view)?.requestId).toBe('r1');
    expect(canSend(view)).toBe(false);
  });

  it('start → thinking, deltas append the preview (streaming), done replaces it with the stored say', () => {
    const view = run([
      ready,
      sent('r1'),
      stream({ requestId: 'r1', kind: 'start' }),
      stream({ requestId: 'r1', kind: 'emotion', emotion: 'happy' }),
    ]);
    expect(view.turns[0]?.status).toEqual({ kind: 'thinking' });
    const streamed = run(
      [stream({ requestId: 'r1', kind: 'delta', text: 'Hel' }), stream({ requestId: 'r1', kind: 'delta', text: 'lo' })],
      view,
    );
    expect(streamed.turns[0]).toMatchObject({ status: { kind: 'streaming' }, text: 'Hello' });
    const done = reduce(
      streamed,
      stream({ requestId: 'r1', kind: 'done', messageId: 7, say: 'Hello there.', emotion: 'happy', action: null }),
    );
    expect(done.turns[0]).toMatchObject({ status: { kind: 'done', messageId: 7 }, text: 'Hello there.' });
    expect(runningTurn(done)).toBeUndefined();
    expect(canSend(done)).toBe(true);
  });

  it('an error end shows the line, the code and (busy only) the retry-after; the preview is dropped', () => {
    const view = run([
      ready,
      sent('r1'),
      stream({ requestId: 'r1', kind: 'start' }),
      stream({ requestId: 'r1', kind: 'delta', text: 'partial' }),
      stream({ requestId: 'r1', kind: 'error', code: 'busy', say: 'Swamped.', retryAfterS: 30 }),
    ]);
    expect(view.turns[0]).toMatchObject({ status: { kind: 'error', code: 'busy', retryAfterS: 30 }, text: 'Swamped.' });
    const noLine = run(
      [sent('r2'), stream({ requestId: 'r2', kind: 'error', code: 'provider', say: null, retryAfterS: null })],
      view,
    );
    expect(noLine.turns[1]).toMatchObject({ status: { kind: 'error', code: 'provider', retryAfterS: null }, text: '' });
  });

  it('a refused send removes the turn, restores the typed text and shows why', () => {
    const view = run([ready, sent('r1', 'my question'), { type: 'refused', requestId: 'r1', reason: 'turn-running' }]);
    expect(view.turns).toEqual([]);
    expect(view.draft).toBe('my question');
    expect(view.notice).toEqual({ kind: 'refused', reason: 'turn-running' });
    // The next send clears the notice.
    expect(reduce(view, sent('r2')).notice).toBeUndefined();
  });

  it('an error end puts the sent text back into an empty draft (no resend); a typed draft is kept', () => {
    const failed = run([
      ready,
      sent('r1', 'why so slow?'),
      stream({ requestId: 'r1', kind: 'start' }),
      stream({ requestId: 'r1', kind: 'error', code: 'offline', say: null, retryAfterS: null }),
    ]);
    expect(failed.draft).toBe('why so slow?');
    expect(runningTurn(failed)).toBeUndefined();
    const typed = run([
      ready,
      sent('r1', 'why so slow?'),
      { type: 'draft', text: 'something else' },
      stream({ requestId: 'r1', kind: 'error', code: 'busy', say: null, retryAfterS: 5 }),
    ]);
    expect(typed.draft).toBe('something else');
  });

  it('an error end of a chip or adopted turn leaves the draft alone; a done turn restores nothing', () => {
    const chip = run([
      ready,
      { type: 'sent', requestId: 'c1', prompt: { kind: 'chip', chip: 'disk' } },
      stream({ requestId: 'c1', kind: 'error', code: 'provider', say: null, retryAfterS: null }),
    ]);
    expect(chip.draft).toBe('');
    const done = run([
      ready,
      sent('r1', 'hello'),
      stream({ requestId: 'r1', kind: 'done', messageId: 1, say: 'Hi.', emotion: 'neutral', action: null }),
    ]);
    expect(done.draft).toBe('');
  });

  it('a refusal after the stream already started is stale and changes nothing', () => {
    const view = run([ready, sent('r1'), stream({ requestId: 'r1', kind: 'start' })]);
    expect(reduce(view, { type: 'refused', requestId: 'r1', reason: 'rate-limited' })).toBe(view);
  });

  it('a chip turn keeps the draft', () => {
    const view = run([
      ready,
      { type: 'draft', text: 'half typed' },
      { type: 'sent', requestId: 'c1', prompt: { kind: 'chip', chip: 'disk' } },
    ]);
    expect(view.draft).toBe('half typed');
    expect(view.turns[0]?.prompt).toEqual({ kind: 'chip', chip: 'disk' });
  });
});

describe('chat view: requests main started', () => {
  it('adopts a start for a request id the page never sent (the tray «explain»)', () => {
    const view = run([ready, stream({ requestId: 'tray-1', kind: 'start' })]);
    expect(view.turns).toEqual([
      expect.objectContaining({ requestId: 'tray-1', prompt: { kind: 'adopted' }, status: { kind: 'thinking' } }),
    ]);
    expect(runningTurn(view)?.requestId).toBe('tray-1');
  });

  it('ignores anything but a start for an unknown request, and anything after a turn ended', () => {
    const unknown = run([ready, stream({ requestId: 'x', kind: 'delta', text: 'ghost' })]);
    expect(unknown.turns).toEqual([]);
    const ended = run([
      ready,
      sent('r1'),
      stream({ requestId: 'r1', kind: 'start' }),
      stream({ requestId: 'r1', kind: 'error', code: 'aborted', say: 'Stopped.', retryAfterS: null }),
    ]);
    expect(reduce(ended, stream({ requestId: 'r1', kind: 'delta', text: 'late' }))).toBe(ended);
  });
});

describe('chat view: disclosure', () => {
  it('a started turn is held while the disclosure is needed; the ack (main re-plans) releases it', () => {
    const needed = state({
      status: { kind: 'enabled', disclosure: { kind: 'needed', destination: 'https://api.anthropic.com', dev: false } },
    });
    const view = run([{ type: 'state', state: needed }, sent('r1'), stream({ requestId: 'r1', kind: 'start' })]);
    expect(heldForDisclosure(view)).toBe(true);
    // Nothing new can be sent (typed or chip) until the disclosure is acknowledged.
    expect(canSend({ ...view, turns: [] })).toBe(false);
    const acked = run([ready, stream({ requestId: 'r1', kind: 'delta', text: 'Hi' })], view);
    expect(heldForDisclosure(acked)).toBe(false);
    expect(
      canSend(
        reduce(
          acked,
          stream({ requestId: 'r1', kind: 'done', messageId: 3, say: 'Hi.', emotion: 'neutral', action: null }),
        ),
      ),
    ).toBe(true);
    expect(acked.turns[0]?.status).toEqual({ kind: 'streaming' });
  });
});

describe('chat view: the CI chip (M4-25 finding 6)', () => {
  const needed = state({
    status: { kind: 'enabled', disclosure: { kind: 'needed', destination: 'https://api.anthropic.com', dev: false } },
  });

  it('is sendable in a disabled chat: main answers «Чому червоний?» with its template without a provider', () => {
    for (const reason of ['no-provider', 'no-key', 'no-secrets'] as const) {
      const view = run([{ type: 'state', state: state({ status: { kind: 'disabled', reason } }) }]);
      expect(canSend(view), reason).toBe(false);
      expect(canSendCi(view), reason).toBe(true);
    }
  });

  it('is sendable in an enabled, acknowledged chat', () => {
    expect(canSendCi(run([ready]))).toBe(true);
  });

  it('waits for the disclosure ack when a provider is on (the turn may call it), and for main’s first state', () => {
    expect(canSendCi(run([{ type: 'state', state: needed }]))).toBe(false);
    expect(canSendCi(emptyView())).toBe(false);
  });

  it('canSendChip: the CI chip follows canSendCi, every other chip canSend', () => {
    const disabled = run([{ type: 'state', state: state({ status: { kind: 'disabled', reason: 'no-provider' } }) }]);
    expect(canSendChip(disabled, 'explain-ci')).toBe(true);
    for (const chip of ['slow', 'disk', 'explain-clipboard'] as const) {
      expect(canSendChip(disabled, chip), chip).toBe(false);
      expect(canSendChip(run([ready]), chip), chip).toBe(true);
    }
    expect(canSendChip(run([{ type: 'state', state: needed }]), 'explain-ci')).toBe(false);
  });

  it('ciChipTemplate: a disabled chat answers the CI chip with a template (no AI); an enabled one may call it', () => {
    for (const reason of ['no-provider', 'no-key', 'no-secrets'] as const) {
      expect(
        ciChipTemplate(run([{ type: 'state', state: state({ status: { kind: 'disabled', reason } }) }])),
        reason,
      ).toBe(true);
    }
    expect(ciChipTemplate(run([ready]))).toBe(false);
    expect(ciChipTemplate(run([{ type: 'state', state: needed }]))).toBe(false);
    expect(ciChipTemplate(emptyView())).toBe(false);
  });

  it('is busy while any turn runs, in a disabled chat too', () => {
    const disabled = state({ status: { kind: 'disabled', reason: 'no-provider' } });
    expect(canSendCi(run([{ type: 'state', state: disabled }, sent('r1')]))).toBe(false);
    expect(canSendCi(run([ready, sent('r1')]))).toBe(false);
  });
});

describe('chat view: tool traces', () => {
  const base = run([ready, sent('r1'), stream({ requestId: 'r1', kind: 'start' })]);
  const trace = (over: Partial<Extract<Stream, { kind: 'trace' }>>): ViewEvent =>
    stream({
      requestId: 'r1',
      kind: 'trace',
      traceId: 0,
      tool: 'remember_fact',
      source: 'builtin',
      state: 'running',
      ms: null,
      factId: null,
      ...over,
    });

  it('a trace line updates in place by traceId, in arrival order', () => {
    const view = run(
      [
        trace({}),
        trace({ traceId: 1, tool: 'get_disk_usage' }),
        trace({ state: 'ok', ms: 400, factId: 9 }),
        trace({ traceId: 1, tool: 'get_disk_usage', state: 'denied', ms: 0 }),
      ],
      base,
    );
    expect(view.turns[0]?.traces).toEqual([
      { traceId: 0, tool: 'remember_fact', state: 'ok', ms: 400, factId: 9, undo: 'none' },
      { traceId: 1, tool: 'get_disk_usage', state: 'denied', ms: 0, factId: null, undo: 'none' },
    ]);
  });

  it('undo marks the fact line pending, then undone or failed', () => {
    const view = run([trace({ state: 'ok', ms: 400, factId: 9 })], base);
    const pending = reduce(view, { type: 'undo', requestId: 'r1', traceId: 0, undo: 'pending' });
    expect(pending.turns[0]?.traces[0]?.undo).toBe('pending');
    expect(
      reduce(pending, { type: 'undo', requestId: 'r1', traceId: 0, undo: 'undone' }).turns[0]?.traces[0]?.undo,
    ).toBe('undone');
  });
});

describe('chat view: chat:state', () => {
  const done = run([
    ready,
    sent('r1'),
    stream({ requestId: 'r1', kind: 'start' }),
    stream({ requestId: 'r1', kind: 'done', messageId: 2, say: 'Hi.', emotion: 'neutral', action: null }),
  ]);

  it('keeps the page’s finished turns while the stored history is unchanged (a side flip)', () => {
    expect(reduce(done, { type: 'state', state: state({ side: 'left' }) }).turns).toHaveLength(1);
  });

  it('a new history supersedes the finished turns (they are stored now); a running turn stays', () => {
    const history: ChatState['history'] = [
      { id: 1, role: 'user', text: 'hi' },
      { id: 2, role: 'assistant', text: 'Hi.' },
    ];
    const running = run([sent('r2'), stream({ requestId: 'r2', kind: 'start' })], done);
    const view = reduce(running, { type: 'state', state: state({ history }) });
    expect(view.info?.history).toEqual(history);
    expect(view.turns.map((turn) => turn.requestId)).toEqual(['r2']);
  });

  it('disabled blocks sending', () => {
    const view = reduce(done, { type: 'state', state: state({ status: { kind: 'disabled', reason: 'no-key' } }) });
    expect(canSend(view)).toBe(false);
    expect(canSend(emptyView())).toBe(false);
  });

  it('new chat clears the page’s turns and notice', () => {
    const view = run([{ type: 'refused', requestId: 'zz', reason: 'disabled' }, { type: 'new-chat' }], done);
    expect(view.turns).toEqual([]);
    expect(view.notice).toBeUndefined();
  });
});
