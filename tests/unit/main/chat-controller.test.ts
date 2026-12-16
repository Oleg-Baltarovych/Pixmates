// M2-18 (ADR 017 §1): the chat bubble's controller over a fake window, a fake stage and fake turns — open places the
// bubble and starts the core session, close / `EndChat` abort and hide (idempotent, order-free), the hidden window is
// destroyed after `CHAT_KEEP_HIDDEN_MS` (fake timers), it holds the worker while it exists, `chat:state` is pushed on
// load and every open, the bubble follows the character, the tray's «explain» waits for the page, copy reads the
// stored reply.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_KEEP_HIDDEN_MS, SAY_MAX } from '../../../src/content/ai.ts';
import { CHAT_BUBBLE, CHAT_NOTICE } from '../../../src/content/chat.ts';
import {
  NOTICE_HOLD_MAX_MS,
  NOTICE_READ_MS_PER_CHAR,
  NOTICE_SHOW_MAX_MS,
  NOTICE_WELCOME_SHOW_MS,
  NOTICE_SHOW_MS,
} from '../../../src/content/dev.ts';
import {
  ChatController,
  handoffEventOf,
  noticeMaxDip,
  noticeShowMs,
  type ChatTurnsPort,
  type ChatWindowHooks,
} from '../../../src/main/chat/controller.ts';
import type { HandoffDraft, TransferResult } from '../../../src/main/companion/handoffs.ts';
import type { ChatCoreEvent, DipBox } from '../../../src/main/stage/controller.ts';
import { CHANNEL } from '../../../src/shared/ipc.ts';

const WORK = { x: 0, y: 0, width: 1920, height: 1032 };
/** A stored reply longer than the bubble's `SAY_MAX` view. */
const LONG_REPLY = 'x'.repeat(SAY_MAX + 300);

function harness() {
  let hooks: ChatWindowHooks | undefined;
  let exists = false;
  const sent: [string, unknown][] = [];
  const window = {
    create: vi.fn((_bounds: unknown, h: ChatWindowHooks) => {
      hooks = h;
      exists = true;
    }),
    exists: () => exists,
    place: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    destroy: vi.fn(() => {
      exists = false;
      hooks?.onClosed();
    }),
    contents: () =>
      exists
        ? { send: (channel: string, payload: unknown) => sent.push([channel, payload]), isDestroyed: () => false }
        : undefined,
  };
  const events: ChatCoreEvent[] = [];
  const stage = {
    active: 'pixmates.maid' as string | undefined,
    chatting: true,
    hidden: false,
    frame: { x: 400, y: 900, width: 136, height: 132 } as DipBox | undefined,
    chatFrame() {
      return this.frame;
    },
    /** What the core answers to an open (a refused one: `EndChat`). */
    refuse: false,
    chatEvent: vi.fn((event: ChatCoreEvent) => {
      events.push(event);
      if (event.type === 'chat' && event.op === 'open' && stage.refuse) controller.endChat();
    }),
  };
  const turns = {
    start: vi.fn((): ReturnType<ChatTurnsPort['start']> => ({ accepted: true })),
    abort: vi.fn(),
    newChat: vi.fn(),
    ackPrivacy: vi.fn(),
    status: vi.fn((): ReturnType<ChatTurnsPort['status']> => ({ kind: 'enabled', disclosure: { kind: 'none' } })),
    history: vi.fn((): ReturnType<ChatTurnsPort['history']> => [
      { id: 1, role: 'user', text: 'hi' },
      { id: 2, role: 'assistant', text: 'Run:\n```sh\npnpm i\n```\nthen\n```\npnpm dev\n```' },
    ]),
    /** The stored rows' full text (the history above is the bubble's cut view). */
    replyText: vi.fn((id: number): string | undefined =>
      id === 2
        ? 'Run:\n```sh\npnpm i\n```\nthen\n```\npnpm dev\n```'
        : id === 3
          ? LONG_REPLY
          : id === 4
            ? `${'x'.repeat(SAY_MAX)}\n\`\`\`\nhidden\n\`\`\``
            : undefined,
    ),
    dispose: vi.fn(),
    currentConversation: vi.fn((): number | null | undefined => undefined),
  } satisfies ChatTurnsPort;
  const drafts = {
    live: [] as HandoffDraft[],
    transfer: vi.fn((): TransferResult => ({ ok: true, handoffId: 9 })),
    cancel: vi.fn(() => true),
    list: vi.fn((conversation: number | null) => drafts.live.filter((d) => d.conversationId === conversation)),
  };
  const holdWorker = vi.fn();
  const writeClipboard = vi.fn();
  const openSettings = vi.fn();
  const ci = { failure: false };
  const controller: ChatController = new ChatController({
    window,
    stage,
    workArea: () => WORK,
    opaque: false,
    locale: () => 'uk',
    turns,
    holdWorker,
    undoFact: () => true,
    writeClipboard,
    newId: () => 'tray-1',
    openSettings,
    drafts,
    ciFailure: () => ci.failure,
    log: () => undefined,
  });
  const load = (): void => {
    hooks?.onReady();
    hooks?.onLoad();
  };
  const states = () => sent.filter(([channel]) => channel === CHANNEL.chatState).map(([, p]) => p);
  const handoffs = () => sent.filter(([channel]) => channel === CHANNEL.chatHandoff).map(([, p]) => p);
  const notices = () => sent.filter(([channel]) => channel === CHANNEL.chatNotice).map(([, p]) => p);
  return {
    controller,
    window,
    stage,
    events,
    turns,
    holdWorker,
    writeClipboard,
    openSettings,
    load,
    states,
    handoffs,
    notices,
    drafts,
    ci,
    hooks: () => hooks,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ChatController open settings (M2-23)', () => {
  it('opens settings and leaves the bubble as it is; nothing after dispose', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.openSettings('memory');
    expect(h.openSettings).toHaveBeenCalledExactlyOnceWith('memory');
    expect(h.controller.isOpen).toBe(true);
    expect(h.window.hide).not.toHaveBeenCalled();
    h.controller.dispose();
    h.controller.openSettings();
    expect(h.openSettings).toHaveBeenCalledOnce();
  });
});

describe('ChatController open / close', () => {
  it('open places the bubble beside the character, opens the core session on that side and shows on ready', () => {
    const h = harness();
    h.controller.open();
    expect(h.window.create).toHaveBeenCalledWith(
      {
        x: 400 + 136 + CHAT_BUBBLE.gapDip,
        y: 900 + 132 - CHAT_BUBBLE.heightDip,
        width: CHAT_BUBBLE.widthDip,
        height: CHAT_BUBBLE.heightDip,
      },
      expect.anything(),
    );
    expect(h.events).toEqual([{ type: 'chat', op: 'open', side: 'right' }]);
    expect(h.window.show).not.toHaveBeenCalled();
    h.load();
    expect(h.window.show).toHaveBeenCalledOnce();
    expect(h.holdWorker).toHaveBeenCalledWith(true);
    expect(h.states()).toEqual([
      expect.objectContaining({
        characterKey: 'pixmates.maid',
        nameKey: 'character.maid.name',
        side: 'right',
        opaque: false,
      }),
    ]);
  });

  it('pushes chat:state on every open and on each page load', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.close();
    h.controller.open();
    h.hooks()?.onLoad();
    expect(h.states()).toHaveLength(3);
    expect(h.window.create).toHaveBeenCalledOnce();
  });

  it('close aborts the request, ends the core session, hides; the window is destroyed after CHAT_KEEP_HIDDEN_MS', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.close();
    expect(h.turns.abort).toHaveBeenCalled();
    expect(h.events.at(-1)).toEqual({ type: 'chat', op: 'close' });
    expect(h.window.hide).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS - 1);
    expect(h.window.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.destroy).toHaveBeenCalledOnce();
    // The window no longer holds the worker: its idle unload may start.
    expect(h.holdWorker).toHaveBeenLastCalledWith(false);
  });

  it('reopening within CHAT_KEEP_HIDDEN_MS keeps the window', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.close();
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS - 10);
    h.controller.open();
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS * 2);
    expect(h.window.destroy).not.toHaveBeenCalled();
    expect(h.window.place).toHaveBeenCalled();
  });

  it('EndChat is idempotent and order-free: before any window, twice, and after the bubble closed', () => {
    const h = harness();
    h.controller.endChat();
    expect(h.window.hide).not.toHaveBeenCalled();
    h.controller.open();
    h.load();
    h.controller.endChat();
    h.controller.endChat();
    h.controller.close();
    expect(h.window.hide).toHaveBeenCalledOnce();
    // The core ended its session itself: EndChat sends no close back.
    expect(h.events.filter((e) => e.type === 'chat' && e.op === 'close')).toEqual([]);
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS);
    expect(h.window.destroy).toHaveBeenCalledOnce();
  });

  it('an open the core refuses (EndChat during the open) creates and shows nothing', () => {
    const h = harness();
    h.stage.refuse = true;
    h.controller.open();
    expect(h.window.create).not.toHaveBeenCalled();
    expect(h.controller.isOpen).toBe(false);
  });

  it('a window that dies while open ends the session', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.window.destroy();
    expect(h.controller.isOpen).toBe(false);
    expect(h.events.at(-1)).toEqual({ type: 'chat', op: 'close' });
  });

  it('Alt+F4 closes like the close button', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.hooks()?.onCloseRequest();
    expect(h.window.hide).toHaveBeenCalledOnce();
    expect(h.controller.isOpen).toBe(false);
  });

  it('no built-in character on stage: nothing opens', () => {
    const h = harness();
    h.stage.active = 'user.someone';
    h.controller.open();
    expect(h.window.create).not.toHaveBeenCalled();
    expect(() => h.controller.getState()).toThrow();
  });

  it('dispose clears the destroy timer and disposes the turns', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.close();
    h.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.turns.dispose).toHaveBeenCalled();
  });

  it('after dispose a window teardown dispatches nothing to the stage, the turns or the worker', () => {
    const h = harness();
    h.controller.open();
    h.load();
    const events = h.events.length;
    h.controller.dispose();
    h.turns.abort.mockClear();
    h.holdWorker.mockClear();
    h.window.destroy();
    h.controller.close();
    expect(h.events).toHaveLength(events);
    expect(h.turns.abort).not.toHaveBeenCalled();
    expect(h.holdWorker).not.toHaveBeenCalled();
  });
});

describe('ChatController follows the character', () => {
  it('moves the bubble once the body rests somewhere new, and re-faces when the side flips', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.controller.sync();
    expect(h.window.place).not.toHaveBeenCalled();
    // Dragged: no move until the body is back in the chat pose.
    h.stage.chatting = false;
    h.stage.frame = { x: 1750, y: 500, width: 136, height: 132 };
    h.controller.sync();
    expect(h.window.place).not.toHaveBeenCalled();
    h.stage.chatting = true;
    h.controller.sync();
    expect(h.window.place).toHaveBeenCalledOnce();
    expect(h.events.at(-1)).toEqual({ type: 'chat', op: 'open', side: 'left' });
    expect(h.states().at(-1)).toMatchObject({ side: 'left' });
  });

  it('a sub-pixel change of the frame does not move the bubble', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.stage.frame = { x: 400.2, y: 899.7, width: 136.3, height: 131.8 };
    h.controller.sync();
    expect(h.window.place).not.toHaveBeenCalled();
  });
});

describe('ChatController requests', () => {
  it('sends and chips go to the turns only while open', () => {
    const h = harness();
    expect(h.controller.send({ requestId: 'r1', text: 'hi' })).toEqual({ accepted: false, reason: 'disabled' });
    h.controller.open();
    expect(h.controller.send({ requestId: 'r1', text: 'hi' })).toEqual({ accepted: true });
    expect(h.controller.chip({ requestId: 'r2', chip: 'slow' })).toEqual({ accepted: true });
    expect(h.turns.start.mock.calls).toEqual([
      ['r1', { kind: 'message', text: 'hi' }],
      ['r2', { kind: 'chip', chip: 'slow' }],
    ]);
  });

  it('counts every turn asked for (send, chip, tray «explain»), for the perf unload check (M2-28)', () => {
    const h = harness();
    expect(h.controller.turnsRequested).toBe(0);
    h.controller.send({ requestId: 'r0', text: 'closed' });
    expect(h.controller.turnsRequested).toBe(1);
    h.controller.open();
    h.controller.chip({ requestId: 'r1', chip: 'slow' });
    h.load();
    h.controller.explainClipboard();
    expect(h.controller.turnsRequested).toBe(3);
  });

  it('the tray «explain» starts the chip only once the page has loaded', () => {
    const h = harness();
    h.controller.explainClipboard();
    expect(h.turns.start).not.toHaveBeenCalled();
    h.load();
    expect(h.turns.start).toHaveBeenCalledWith('tray-1', { kind: 'chip', chip: 'explain-clipboard' });
    h.turns.start.mockClear();
    h.controller.explainClipboard();
    expect(h.turns.start).toHaveBeenCalledOnce();
  });

  it('closing before the page loads drops a pending «explain»', () => {
    const h = harness();
    h.controller.explainClipboard();
    h.controller.close();
    h.load();
    expect(h.turns.start).not.toHaveBeenCalled();
  });

  it('copy writes a stored reply or one of its code blocks; anything else copies nothing', () => {
    const h = harness();
    h.controller.open();
    expect(h.controller.copy({ messageId: 2 })).toEqual({ copied: true });
    expect(h.controller.copy({ messageId: 2, block: 1 })).toEqual({ copied: true });
    expect(h.writeClipboard.mock.calls.map(([text]) => text as string)).toEqual([
      'Run:\n```sh\npnpm i\n```\nthen\n```\npnpm dev\n```',
      'pnpm dev',
    ]);
    expect(h.controller.copy({ messageId: 2, block: 2 })).toEqual({ copied: false });
    expect(h.controller.copy({ messageId: 1 })).toEqual({ copied: false });
    expect(h.controller.copy({ messageId: 99 })).toEqual({ copied: false });
  });

  it('copy takes the full stored reply, not the bubble’s SAY_MAX view', () => {
    const h = harness();
    h.controller.open();
    expect(h.controller.copy({ messageId: 3 })).toEqual({ copied: true });
    expect(h.writeClipboard).toHaveBeenCalledWith(LONG_REPLY);
  });

  it('copy numbers code blocks over the bubble’s SAY_MAX view: a block past it is not there', () => {
    const h = harness();
    h.controller.open();
    expect(h.controller.copy({ messageId: 4, block: 0 })).toEqual({ copied: false });
    expect(h.writeClipboard).not.toHaveBeenCalled();
  });

  it('copy while the bubble is closed copies nothing', () => {
    const h = harness();
    expect(h.controller.copy({ messageId: 2 })).toEqual({ copied: false });
    h.controller.open();
    h.controller.close();
    expect(h.controller.copy({ messageId: 2 })).toEqual({ copied: false });
    expect(h.writeClipboard).not.toHaveBeenCalled();
  });
});

describe('ChatController dev companion (M4-16)', () => {
  const DRAFT = '0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91';
  const draft = (conversationId: number | null): HandoffDraft => ({
    draftId: DRAFT,
    conversationId,
    title: 'Fix the date test',
    body: 'Pin the clock.',
    tainted: true,
    createdAt: 1,
  });

  it('the explain-ci chip starts the explain-ci request (main reads the held failure); other chips stay chips', () => {
    const h = harness();
    h.controller.open();
    h.controller.chip({ requestId: 'r1', chip: 'explain-ci' });
    h.controller.chip({ requestId: 'r2', chip: 'disk' });
    expect(h.turns.start.mock.calls).toEqual([
      ['r1', { kind: 'explain-ci' }],
      ['r2', { kind: 'chip', chip: 'disk' }],
    ]);
  });

  it('transfer and cancel act on the drafts; their answers pass through', () => {
    const h = harness();
    expect(h.controller.transferHandoff({ draftId: DRAFT, title: 'T', body: 'B' })).toEqual({ ok: true, handoffId: 9 });
    expect(h.drafts.transfer).toHaveBeenCalledWith(DRAFT, { title: 'T', body: 'B' });
    h.drafts.transfer.mockReturnValueOnce({ ok: false, code: 'queue-full' });
    expect(h.controller.transferHandoff({ draftId: DRAFT, title: 'T', body: 'B' })).toEqual({
      ok: false,
      code: 'queue-full',
    });
    h.controller.cancelHandoff(DRAFT);
    expect(h.drafts.cancel).toHaveBeenCalledWith(DRAFT);
  });

  it('handoff events reach a loaded page only; a (re)load gets the current conversation’s live drafts again', () => {
    const h = harness();
    h.controller.handoff({ state: 'taken', handoffId: 3 });
    expect(h.handoffs()).toEqual([]);
    h.drafts.live = [draft(7), { ...draft(8), draftId: '1b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91' }];
    h.turns.currentConversation.mockReturnValue(7);
    h.controller.open();
    h.load();
    expect(h.handoffs()).toEqual([
      { state: 'draft', draftId: DRAFT, title: 'Fix the date test', body: 'Pin the clock.', tainted: true },
    ]);
    h.controller.handoff({ state: 'taken', handoffId: 3 });
    expect(h.handoffs()).toHaveLength(2);
  });

  it('maps every draft event to its chat:handoff state', () => {
    expect(handoffEventOf({ kind: 'draft', draft: draft(null) })).toEqual({
      state: 'draft',
      draftId: DRAFT,
      title: 'Fix the date test',
      body: 'Pin the clock.',
      tainted: true,
    });
    expect(handoffEventOf({ kind: 'ready', draftId: DRAFT, handoffId: 4 })).toEqual({
      state: 'ready',
      draftId: DRAFT,
      handoffId: 4,
    });
    expect(handoffEventOf({ kind: 'cancelled', draftId: DRAFT })).toEqual({ state: 'cancelled', draftId: DRAFT });
    expect(handoffEventOf({ kind: 'expired', draftId: DRAFT })).toEqual({ state: 'expired', draftId: DRAFT });
  });
});

describe('ChatController CI failure flag (M4-24)', () => {
  it('chat:state carries whether the watcher holds a failure; ciChanged pushes it to a loaded page only', () => {
    const h = harness();
    h.controller.ciChanged();
    expect(h.states()).toEqual([]);
    h.controller.open();
    h.load();
    expect(h.states().at(-1)).toMatchObject({ ciFailure: false });
    h.ci.failure = true;
    h.controller.ciChanged();
    expect(h.states().at(-1)).toMatchObject({ ciFailure: true });
    expect(h.controller.getState().ciFailure).toBe(true);
  });
});

describe('ChatController dev notices (M4-17)', () => {
  const QUOTE = { kind: 'quote', text: 'Тести зелені.' } as const;
  /** The quote's read time (`noticeShowMs`). */
  const SHOW = noticeShowMs(QUOTE);

  it('bubble closed: the notice window is created at the notice cap and shown without focus, holding no worker', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    expect(h.window.create).toHaveBeenCalledTimes(1);
    const bounds = h.window.create.mock.calls[0]?.[0] as { height: number };
    expect(bounds.height).toBe(CHAT_NOTICE.maxDip);
    h.load();
    expect(h.window.showInactive).toHaveBeenCalledTimes(1);
    expect(h.window.show).not.toHaveBeenCalled();
    expect(h.holdWorker).not.toHaveBeenCalled();
    // No chat session: the body is not put in the chat pose.
    expect(h.events).toEqual([]);
    expect(h.states().at(-1)).toMatchObject({ mode: 'notice' });
    expect(h.notices()).toEqual([{ id: 'n1', notice: QUOTE }]);
    expect(h.controller.getState().mode).toBe('notice');
  });

  it('hides after the read time, then the window goes after CHAT_KEEP_HIDDEN_MS', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    vi.advanceTimersByTime(SHOW - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.controller.getState().mode).toBe('chat');
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS);
    expect(h.window.destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hovered / focused keeps it; the release starts a fresh read time', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    vi.advanceTimersByTime(SHOW - 100);
    h.controller.noticeHold(true);
    vi.advanceTimersByTime(SHOW * 3);
    expect(h.window.hide).not.toHaveBeenCalled();
    // Only the hold cap is left.
    expect(vi.getTimerCount()).toBe(1);
    h.controller.noticeHold(false);
    vi.advanceTimersByTime(SHOW - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
  });

  it('a page that never releases its hold: closed after NOTICE_HOLD_MAX_MS anyway (M4-24)', () => {
    expect(NOTICE_HOLD_MAX_MS).toBeGreaterThan(SHOW);
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.controller.noticeHold(true);
    // Toggling the hold does not restart the cap.
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS / 2);
    h.controller.noticeHold(false);
    h.controller.noticeHold(true);
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS / 2 - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.controller.getState().mode).toBe('chat');
    // A late hold report after the close changes nothing; only the destroy timer is left.
    h.controller.noticeHold(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS);
    expect(h.window.destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a new notice while held starts a fresh cap (main shows it, not the page)', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.controller.noticeHold(true);
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS - 100);
    h.controller.showNotice('n2', QUOTE);
    vi.advanceTimersByTime(NOTICE_HOLD_MAX_MS - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
  });

  it('the CI chip in notice mode is refused and starts nothing (only an open chat answers it, M4-24)', () => {
    const h = harness();
    h.controller.showNotice('n1', { kind: 'ci-red', say: null, workflow: 'CI', job: 'build', step: 'test' });
    h.load();
    expect(h.controller.getState().mode).toBe('notice');
    expect(h.controller.chip({ requestId: 'r1', chip: 'explain-ci' })).toEqual({ accepted: false, reason: 'disabled' });
    expect(h.turns.start).not.toHaveBeenCalled();
  });

  it('a second notice while shown: one window, shown once, the wait restarts (the wait + the cap)', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    vi.advanceTimersByTime(SHOW - 100);
    const line = { kind: 'line', say: 'CI знову зелений.' } as const;
    h.controller.showNotice('n2', line);
    expect(h.window.create).toHaveBeenCalledTimes(1);
    expect(h.window.showInactive).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(noticeShowMs(line) - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.notices()).toHaveLength(2);
  });

  it('a hidden notice window shown again: showInactive, released (an old hold does not stick)', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.controller.noticeHold(true);
    h.controller.close();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    h.controller.showNotice('n2', QUOTE);
    expect(h.window.create).toHaveBeenCalledTimes(1);
    expect(h.window.showInactive).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(SHOW);
    expect(h.window.hide).toHaveBeenCalledTimes(2);
  });

  it('notices sent before the page loaded arrive on load, in order', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.controller.showNotice('n2', { kind: 'notify', level: 'info', title: 'T' });
    expect(h.notices()).toEqual([]);
    h.load();
    expect(h.notices().map((n) => (n as { id: string }).id)).toEqual(['n1', 'n2']);
  });

  it('bubble open: a log entry only — no window shown, no timer, nothing hidden', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.window.show.mockClear();
    h.controller.showNotice('n1', QUOTE);
    expect(h.notices()).toEqual([{ id: 'n1', notice: QUOTE }]);
    expect(h.window.showInactive).not.toHaveBeenCalled();
    expect(h.window.show).not.toHaveBeenCalled();
    expect(h.window.create).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SHOW * 2);
    expect(h.window.hide).not.toHaveBeenCalled();
    expect(h.controller.getState().mode).toBe('chat');
  });

  it('an open while the notice shows turns it into the chat: full size, focused, worker held, no auto-hide', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.controller.open();
    expect(h.window.create).toHaveBeenCalledTimes(1);
    const placed = h.window.place.mock.calls.at(-1)?.[0] as { height: number };
    expect(placed.height).toBe(CHAT_BUBBLE.heightDip);
    expect(h.window.show).toHaveBeenCalledTimes(1);
    expect(h.holdWorker).toHaveBeenCalledWith(true);
    expect(h.states().at(-1)).toMatchObject({ mode: 'chat' });
    vi.advanceTimersByTime(SHOW * 2);
    expect(h.window.hide).not.toHaveBeenCalled();
    // The hold report of a chat bubble changes nothing.
    h.controller.noticeHold(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('close (×, Esc, Alt+F4) in notice mode hides it without a chat close for the core', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.hooks()?.onCloseRequest();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([]);
    expect(h.turns.abort).not.toHaveBeenCalled();
  });

  it('no built-in character or no frame: nothing; nothing after dispose, and dispose clears the timer', () => {
    const h = harness();
    h.stage.active = undefined;
    h.controller.showNotice('n1', QUOTE);
    h.stage.active = 'pixmates.maid';
    h.stage.frame = undefined;
    h.controller.showNotice('n2', QUOTE);
    expect(h.window.create).not.toHaveBeenCalled();
    h.stage.frame = { x: 400, y: 900, width: 136, height: 132 };
    h.controller.showNotice('n3', QUOTE);
    h.load();
    h.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    h.controller.showNotice('n4', QUOTE);
    expect(h.window.showInactive).toHaveBeenCalledTimes(1);
    expect(h.notices()).toHaveLength(1);
  });

  it('hiding the character closes a shown notice bubble; a hidden character gets none (M4-18)', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.stage.hidden = true;
    h.controller.sync();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.controller.getState().mode).toBe('chat');
    expect(h.events).toEqual([]);
    expect(vi.getTimerCount()).toBe(1); // only the destroy wait
    h.controller.showNotice('n2', QUOTE);
    expect(h.window.showInactive).toHaveBeenCalledTimes(1);
    expect(h.notices()).toHaveLength(1);
  });

  it('the notice bubble follows the character while shown, at the notice height, re-siding the tail (M4-18)', () => {
    const h = harness();
    h.stage.chatting = false;
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.window.place.mockClear();
    h.controller.sync();
    expect(h.window.place).not.toHaveBeenCalled();
    h.stage.frame = { x: 1750, y: 500, width: 136, height: 132 };
    h.controller.sync();
    expect(h.window.place).toHaveBeenCalledOnce();
    const placed = h.window.place.mock.calls[0]?.[0] as { height: number; x: number };
    expect(placed.height).toBe(CHAT_NOTICE.maxDip);
    expect(placed.x).toBeLessThan(1750);
    expect(h.states().at(-1)).toMatchObject({ mode: 'notice', side: 'left' });
    // No chat session: the core is not asked to face anything.
    expect(h.events).toEqual([]);
  });

  it('a notice window that dies releases nothing it never held; the next one is created again', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.window.destroy();
    expect(h.holdWorker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    h.controller.showNotice('n2', QUOTE);
    expect(h.window.create).toHaveBeenCalledTimes(2);
  });

  it('fits the page measure (M4-24): clamped to minDip..maxDip, bottom kept at the feet; kept while it follows', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    const feet = 900 + 132;
    const last = (): { y: number; height: number } => h.window.place.mock.calls.at(-1)?.[0] as never;
    h.controller.noticeSize(150);
    expect(last()).toMatchObject({ height: 150, y: feet - 150 });
    h.controller.noticeSize(20);
    expect(last().height).toBe(CHAT_NOTICE.minDip);
    h.controller.noticeSize(4000);
    expect(last().height).toBe(CHAT_NOTICE.maxDip);
    // A repeat moves nothing.
    h.window.place.mockClear();
    h.controller.noticeSize(4000);
    expect(h.window.place).not.toHaveBeenCalled();
    // Following the character keeps the fitted height.
    h.controller.noticeSize(130);
    h.stage.frame = { x: 600, y: 700, width: 136, height: 132 };
    h.controller.sync();
    expect(last()).toMatchObject({ height: 130, y: 700 + 132 - 130 });
  });

  it('a measure is ignored without a notice bubble (the chat keeps its size; none after dispose)', () => {
    const h = harness();
    h.controller.open();
    h.load();
    h.window.place.mockClear();
    h.controller.noticeSize(120);
    expect(h.window.place).not.toHaveBeenCalled();
    const n = harness();
    n.controller.showNotice('n1', QUOTE);
    n.load();
    n.controller.dispose();
    n.window.place.mockClear();
    n.controller.noticeSize(120);
    expect(n.window.place).not.toHaveBeenCalled();
  });

  it('a new window opens at the cap again (its page has measured nothing yet)', () => {
    const h = harness();
    h.controller.showNotice('n1', QUOTE);
    h.load();
    h.controller.noticeSize(110);
    h.controller.close();
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS);
    expect(h.window.destroy).toHaveBeenCalledTimes(1);
    h.controller.showNotice('n2', QUOTE);
    const created = h.window.create.mock.calls.at(-1)?.[0] as { height: number };
    expect(created.height).toBe(CHAT_NOTICE.maxDip);
  });

  it('read time scales with the text (M4-24): base + per character, capped', () => {
    expect(noticeShowMs({ kind: 'quote', text: 'ab' })).toBe(NOTICE_SHOW_MS + 2 * NOTICE_READ_MS_PER_CHAR);
    const long = { kind: 'quote', text: 'x'.repeat(2000) } as const;
    expect(noticeShowMs(long)).toBe(NOTICE_SHOW_MAX_MS);
    expect(NOTICE_SHOW_MAX_MS).toBeLessThan(NOTICE_HOLD_MAX_MS);
    // The CI card counts its line and its names.
    expect(noticeShowMs({ kind: 'ci-red', say: 'abc', workflow: 'CI', job: null, step: null })).toBe(
      NOTICE_SHOW_MS + 'abc CI'.length * NOTICE_READ_MS_PER_CHAR,
    );
    const h = harness();
    h.controller.showNotice('n1', long);
    h.load();
    vi.advanceTimersByTime(NOTICE_SHOW_MAX_MS - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
  });
  it('the first-run welcome (MD-08): opens at and is fitted up to its own taller cap; a dev notice after it gets the dev cap', () => {
    const welcome = { kind: 'welcome', say: 'Привіт!' } as const;
    expect(CHAT_NOTICE.welcomeMaxDip).toBeGreaterThan(CHAT_NOTICE.maxDip);
    expect(noticeMaxDip(welcome)).toBe(CHAT_NOTICE.welcomeMaxDip);
    expect(noticeMaxDip(QUOTE)).toBe(CHAT_NOTICE.maxDip);
    const h = harness();
    h.controller.showNotice('w1', welcome);
    const created = h.window.create.mock.calls.at(-1)?.[0] as { height: number };
    expect(created.height).toBe(CHAT_NOTICE.welcomeMaxDip);
    h.load();
    const last = (): { height: number } => h.window.place.mock.calls.at(-1)?.[0] as never;
    const tall = CHAT_NOTICE.maxDip + 40;
    h.controller.noticeSize(tall);
    expect(last().height).toBe(tall);
    h.controller.noticeSize(4000);
    expect(last().height).toBe(CHAT_NOTICE.welcomeMaxDip);
    // A dev notice in the same window: back within the dev cap at once, and its measure clamped to it.
    h.controller.showNotice('n1', QUOTE);
    expect(last().height).toBe(CHAT_NOTICE.maxDip);
    h.controller.noticeSize(tall);
    expect(last().height).toBe(CHAT_NOTICE.maxDip);
  });

  it('the first-run welcome (MD-07, MD-08 review): shown for its own longer time (under the hold cap), then hidden, then the window destroyed', () => {
    const welcome = { kind: 'welcome', say: 'Привіт!' } as const;
    expect(noticeShowMs(welcome)).toBe(NOTICE_WELCOME_SHOW_MS);
    expect(NOTICE_WELCOME_SHOW_MS).toBeGreaterThan(NOTICE_SHOW_MAX_MS);
    expect(NOTICE_WELCOME_SHOW_MS).toBeLessThan(NOTICE_HOLD_MAX_MS);
    const h = harness();
    h.controller.showNotice('w1', welcome);
    h.load();
    vi.advanceTimersByTime(NOTICE_WELCOME_SHOW_MS - 1);
    expect(h.window.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CHAT_KEEP_HIDDEN_MS - 1);
    expect(h.window.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.window.destroy).toHaveBeenCalledTimes(1);
  });
});
