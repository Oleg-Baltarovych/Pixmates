// @vitest-environment jsdom
// The chat bubble page (plan M2-21, ADR 017, UI-GUIDE §3): every state it draws from `chat:state` / `chat:stream`, the
// keyboard (Enter / Shift+Enter / Esc), the live region, the adopted tray request, the disclosure ack, the `busy`
// countdown and the tool trace with undo. The page decides nothing: it calls the preload API and draws what main says.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAT_NOTICE } from '../../../src/content/chat.ts';
import { createTranslator } from '../../../src/i18n/translator.ts';
import { HOTKEYS } from '../../../src/main/services/hotkeys.ts';
import { ChatApp } from '../../../src/renderer/chat/ChatApp.tsx';
import { createChat } from '../../../src/renderer/chat/store.ts';
import type { ChatApi, ChatState, IpcResult, PayloadOf, ResponseOf } from '../../../src/shared/ipc.ts';
import { createTranslators } from '../../../src/renderer/shared/locale.ts';

type Stream = PayloadOf<'chat:stream'>;

const t = createTranslator('uk');
const translators = createTranslators();
const DESTINATION = 'https://api.anthropic.com';

const makeState = (over: Partial<ChatState> = {}): ChatState => ({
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

const ok = <T,>(data: T): Promise<IpcResult<T>> => Promise.resolve({ ok: true, data });

/** A preload stand-in: records calls; `push*` deliver main's events. */
function fakeApi(initial: ChatState | null = makeState()) {
  const stateListeners = new Set<(s: ChatState) => void>();
  const streamListeners = new Set<(s: Stream) => void>();
  const noticeListeners = new Set<(n: PayloadOf<'chat:notice'>) => void>();
  const handoffListeners = new Set<(h: PayloadOf<'chat:handoff'>) => void>();
  /** What the next «Передати» answers (a promise the test may hold open). */
  let transfer: () => ReturnType<ChatApi['transferHandoff']> = () => ok({ ok: true, handoffId: 7 });
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push([name, ...args]);
    };
  let sendAck: ResponseOf<'chat:send'> = { accepted: true };
  let undone = true;
  const api: ChatApi = {
    sendMessage: (requestId, text) => {
      calls.push(['send', requestId, text]);
      return ok(sendAck);
    },
    chip: (requestId, chip) => {
      calls.push(['chip', requestId, chip]);
      return ok(sendAck);
    },
    abort: record('abort'),
    newChat: record('new'),
    copy: (messageId, block) => {
      calls.push(['copy', messageId, block]);
      return ok({ copied: true });
    },
    undoFact: (factId) => {
      calls.push(['undo', factId]);
      return ok({ undone });
    },
    ackPrivacy: record('ack'),
    openLink: record('link'),
    close: record('close'),
    openSettings: record('settings'),
    getState: () => {
      calls.push(['get-state']);
      return initial === null ? Promise.resolve({ ok: false, code: 'forbidden' }) : ok(initial);
    },
    onStream: (listener) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    onState: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    transferHandoff: (draftId, title, body) => {
      calls.push(['transfer', draftId, title, body]);
      return transfer();
    },
    cancelHandoff: record('cancel-handoff'),
    onNotice: (listener) => {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    },
    noticeHold: record('notice-hold'),
    noticeSize: record('notice-size'),
    onHandoff: (listener) => {
      handoffListeners.add(listener);
      return () => handoffListeners.delete(listener);
    },
  };
  return {
    api,
    calls,
    named: (name: string) => calls.filter((c) => c[0] === name),
    setAck: (ack: ResponseOf<'chat:send'>) => {
      sendAck = ack;
    },
    setUndone: (value: boolean) => {
      undone = value;
    },
    pushState: (state: ChatState) => {
      act(() => {
        for (const l of stateListeners) l(state);
      });
    },
    pushStream: (...payloads: Stream[]) => {
      act(() => {
        for (const p of payloads) for (const l of streamListeners) l(p);
      });
    },
    pushNotice: (...payloads: PayloadOf<'chat:notice'>[]) => {
      act(() => {
        for (const p of payloads) for (const l of noticeListeners) l(p);
      });
    },
    pushHandoff: (...payloads: PayloadOf<'chat:handoff'>[]) => {
      act(() => {
        for (const p of payloads) for (const l of handoffListeners) l(p);
      });
    },
    setTransfer: (answer: () => ReturnType<ChatApi['transferHandoff']>) => {
      transfer = answer;
    },
    listeners: () => stateListeners.size + streamListeners.size + noticeListeners.size + handoffListeners.size,
  };
}

let ids = 0;
async function setup(initial?: ChatState) {
  const fake = fakeApi(initial ?? makeState());
  const chat = createChat({
    api: fake.api,
    newId: () => `req-${String(++ids)}`,
    schedule: (flush) => {
      flush();
    },
  });
  const view = render(
    <StrictMode>
      <ChatApp chat={chat} translators={translators} />
    </StrictMode>,
  );
  // The `chat:get-state` pull resolves.
  await act(async () => {
    await Promise.resolve();
  });
  const user = userEvent.setup();
  return { ...fake, chat, view, user };
}

const input = (): HTMLElement => screen.getByRole('textbox', { name: 'Повідомлення' });
const log = (): HTMLElement => screen.getByRole('log', { name: 'Розмова' });
const lastSendId = (named: (n: string) => unknown[][]): string => String(named('send').at(-1)?.[1]);

// jsdom has no CSS Font Loading API; the page re-scrolls once `document.fonts.ready` settles.
beforeAll(() => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('chat bubble: load and state', () => {
  it('pulls chat:get-state on mount and draws the character, the greeting and the composer', async () => {
    const h = await setup();
    expect(h.named('get-state').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { level: 1, name: 'Нікс' })).toBeTruthy();
    expect(within(log()).getByText(t('line.maid.greeting'))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Надіслати' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('chat-tail')).toBeTruthy();
    expect(document.activeElement).toBe(input());
  });

  it("translates with the state's locale (D-61): the page text and the character's lines switch with it", async () => {
    const h = await setup(makeState({ locale: 'en' }));
    const en = createTranslator('en');
    expect(screen.getByRole('textbox', { name: en('chat.input') })).toBeTruthy();
    expect(screen.getByRole('log', { name: en('chat.log') })).toBeTruthy();
    expect(screen.getByRole('button', { name: en('chat.send') })).toBeTruthy();
    const enLog = screen.getByRole('log', { name: en('chat.log') });
    expect(within(enLog).getByText(en('line.maid.greeting'))).toBeTruthy();
    expect(within(enLog).queryByText(t('line.maid.greeting'))).toBeNull();
    expect(document.documentElement.lang).toBe('en');
    h.pushState(makeState({ locale: 'uk' }));
    expect(input()).toBeTruthy();
    expect(document.documentElement.lang).toBe('uk');
  });

  it('draws nothing until a state arrives (a failed pull), then a pushed state', async () => {
    const fake = fakeApi(null);
    const chat = createChat({
      api: fake.api,
      newId: () => 'x',
      schedule: (f) => {
        f();
      },
    });
    const { container } = render(<ChatApp chat={chat} translators={translators} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.innerHTML).toBe('');
    fake.pushState(makeState());
    expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  });

  it('shows the stored history; a reply can be copied by its message id', async () => {
    const h = await setup(
      makeState({
        history: [
          { id: 1, role: 'user', text: 'hello' },
          { id: 2, role: 'assistant', text: 'Hi there.' },
        ],
      }),
    );
    expect(within(log()).getByText('hello')).toBeTruthy();
    expect(within(log()).queryByText(t('line.maid.greeting'))).toBeNull();
    const copy = screen.getByRole('button', { name: 'Копіювати відповідь' });
    // The result text sits beside the button, not in it: the button's name never changes under focus. The log is the
    // only live region (M2-29 review: nothing nested, nothing announced twice).
    expect(log().querySelector('[aria-live], [role="alert"], [role="status"]')).toBeNull();
    const feedback = copy.nextElementSibling;
    expect(feedback?.textContent).toBe('');
    await h.user.click(copy);
    expect(h.named('copy')).toEqual([['copy', 2, undefined]]);
    // The log announces the added text; the name stays.
    expect(feedback?.textContent).toBe('Скопійовано');
    expect(copy.getAttribute('aria-label')).toBe('Копіювати відповідь');
  });

  it('a stored reply is Markdown: its code block copies by block index, its link opens through main', async () => {
    const h = await setup(
      makeState({
        history: [
          { id: 7, role: 'user', text: '**not bold** for the user' },
          {
            id: 8,
            role: 'assistant',
            text: 'See [models](https://ollama.com/library).\n```sh\nollama pull qwen3\n```',
          },
        ],
      }),
    );
    // The user's own text stays plain.
    expect(within(log()).getByText('**not bold** for the user')).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: 'Копіювати код' }));
    expect(h.named('copy')).toEqual([['copy', 8, 0]]);
    await h.user.click(screen.getByRole('link', { name: 'models' }));
    expect(h.named('link')).toEqual([['link', 'https://ollama.com/library']]);
  });

  it('a streamed reply has no code copy until it is stored', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' }, { requestId: id, kind: 'delta', text: '```sh\nls' });
    expect(within(log()).getByText('ls')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Копіювати код' })).toBeNull();
    h.pushStream({
      requestId: id,
      kind: 'done',
      messageId: 30,
      say: '```sh\nls\n```',
      emotion: 'neutral',
      action: null,
    });
    await h.user.click(screen.getByRole('button', { name: 'Копіювати код' }));
    expect(h.named('copy')).toEqual([['copy', 30, 0]]);
  });

  it('in compat mode the bubble is opaque and has no tail', async () => {
    await setup(makeState({ opaque: true }));
    expect(screen.queryByTestId('chat-tail')).toBeNull();
  });

  it('unsubscribes on unmount', async () => {
    const h = await setup();
    h.view.unmount();
    expect(h.listeners()).toBe(0);
  });
});

describe('chat bubble: keyboard', () => {
  it('Enter sends the typed text; Shift+Enter adds a line instead', async () => {
    const h = await setup();
    await h.user.type(input(), 'first{Shift>}{Enter}{/Shift}second');
    expect(h.named('send')).toEqual([]);
    expect((input() as HTMLTextAreaElement).value).toBe('first\nsecond');
    await h.user.keyboard('{Enter}');
    expect(h.named('send')).toEqual([['send', expect.any(String), 'first\nsecond']]);
    expect((input() as HTMLTextAreaElement).value).toBe('');
    expect(within(log()).getByText(/first/)).toBeTruthy();
  });

  it('Enter on a blank draft sends nothing', async () => {
    const h = await setup();
    await h.user.type(input(), '   {Enter}');
    expect(h.named('send')).toEqual([]);
  });

  it('Esc closes the bubble (chat:close)', async () => {
    const h = await setup();
    await h.user.keyboard('{Escape}');
    expect(h.named('close')).toHaveLength(1);
  });

  it('Esc is ignored while an IME composes or when something already handled it', async () => {
    const h = await setup();
    fireEvent.keyDown(input(), { key: 'Escape', isComposing: true });
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => {
      window.dispatchEvent(handled);
    });
    expect(h.named('close')).toEqual([]);
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(h.named('close')).toHaveLength(1);
  });

  it('new chat while a turn runs also stops that request', async () => {
    const h = await setup();
    await h.user.type(input(), 'long one{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' });
    await h.user.click(screen.getByRole('button', { name: 'Нова розмова' }));
    expect(h.named('abort')).toEqual([['abort', id]]);
    expect(h.named('new')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Зупинити' })).toBeNull();
  });

  it('the close and new-chat buttons call main; new chat clears the page', async () => {
    const h = await setup();
    await h.user.type(input(), 'hi{Enter}');
    h.pushStream(
      { requestId: lastSendId(h.named), kind: 'start' },
      { requestId: lastSendId(h.named), kind: 'done', messageId: 5, say: 'Hey.', emotion: 'happy', action: null },
    );
    expect(within(log()).getByText('Hey.')).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: 'Нова розмова' }));
    expect(h.named('new')).toHaveLength(1);
    expect(within(log()).queryByText('Hey.')).toBeNull();
    await h.user.click(screen.getByRole('button', { name: 'Закрити чат' }));
    expect(h.named('close')).toHaveLength(1);
  });
});

describe('chat bubble: a turn', () => {
  it('thinking → streaming → done: the tag follows, the log is busy, done.say replaces the preview', async () => {
    const h = await setup();
    await h.user.type(input(), 'why?{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' });
    expect(screen.getByText('думає…')).toBeTruthy();
    expect(log().getAttribute('aria-live')).toBe('polite');
    expect(log().getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('button', { name: 'Зупинити' })).toBeTruthy();
    h.pushStream({ requestId: id, kind: 'delta', text: 'Bec' }, { requestId: id, kind: 'delta', text: 'ause' });
    expect(screen.getByText('говорить')).toBeTruthy();
    expect(within(log()).getByText('Because')).toBeTruthy();
    h.pushStream({
      requestId: id,
      kind: 'done',
      messageId: 9,
      say: 'Because it is.',
      emotion: 'neutral',
      action: null,
    });
    expect(within(log()).queryByText('Because')).toBeNull();
    expect(within(log()).getByText('Because it is.')).toBeTruthy();
    expect(log().getAttribute('aria-busy')).toBeNull();
    expect(screen.queryByText('говорить')).toBeNull();
    expect(screen.getByRole('button', { name: 'Копіювати відповідь' })).toBeTruthy();
  });

  it('Stop aborts the running request; the abort end shows the line without a code', async () => {
    const h = await setup();
    await h.user.type(input(), 'go{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' });
    await h.user.click(screen.getByRole('button', { name: 'Зупинити' }));
    expect(h.named('abort')).toEqual([['abort', id]]);
    h.pushStream({ requestId: id, kind: 'error', code: 'aborted', say: t('line.maid.abort'), retryAfterS: null });
    expect(within(log()).getByText(t('line.maid.abort'))).toBeTruthy();
    expect(within(log()).getByText('Зупинено.')).toBeTruthy();
    expect(within(log()).queryByText(/aborted/)).toBeNull();
    // The Stop button is gone: focus returns to the input, not to the page body.
    expect(document.activeElement).toBe(input());
  });

  it('a chip pressed by keyboard keeps focus while its turn runs (aria-disabled, not disabled; M2-32 O-7)', async () => {
    const h = await setup();
    const chips = screen.getByRole('group', { name: 'Швидкі питання' });
    const chip = within(chips).getByRole('button', { name: t('chat.chip.slow') });
    act(() => {
      chip.focus();
    });
    await h.user.keyboard('{Enter}');
    expect(h.named('chip')).toEqual([['chip', expect.any(String), 'slow']]);
    const id = String(h.named('chip').at(-1)?.[1]);
    h.pushStream({ requestId: id, kind: 'start' });
    expect(document.activeElement).toBe(chip);
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    // A second press while the turn runs is ignored.
    await h.user.keyboard('{Enter}');
    expect(h.named('chip')).toHaveLength(1);
    h.pushStream({ requestId: id, kind: 'done', messageId: 4, say: 'All calm.', emotion: 'neutral', action: null });
    expect(document.activeElement).toBe(chip);
    expect(chip.getAttribute('aria-disabled')).toBeNull();
  });

  it('a turn that ends leaves focus where the user put it (the log)', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' });
    act(() => {
      log().focus();
    });
    h.pushStream({ requestId: id, kind: 'done', messageId: 4, say: 'A.', emotion: 'neutral', action: null });
    expect(document.activeElement).toBe(log());
  });

  it('adopts a start main sent for a request the page never made (tray «explain») and can stop it', async () => {
    const h = await setup();
    h.pushStream({ requestId: 'tray-1', kind: 'start' });
    expect(screen.getByText('думає…')).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: 'Зупинити' }));
    expect(h.named('abort')).toEqual([['abort', 'tray-1']]);
    h.pushStream({
      requestId: 'tray-1',
      kind: 'done',
      messageId: 3,
      say: 'It is a stack trace.',
      emotion: 'think',
      action: null,
    });
    expect(within(log()).getByText('It is a stack trace.')).toBeTruthy();
  });

  it('a chip sends its request and shows its question; chips are off while a turn runs', async () => {
    const h = await setup();
    const chips = screen.getByRole('group', { name: 'Швидкі питання' });
    await h.user.click(within(chips).getByRole('button', { name: t('chat.chip.disk') }));
    expect(h.named('chip')).toEqual([['chip', expect.any(String), 'disk']]);
    expect(within(log()).getByText(t('chat.chip.disk'))).toBeTruthy();
    for (const chip of within(chips).getAllByRole('button')) expect(chip.getAttribute('aria-disabled')).toBe('true');
  });

  it('a refused send restores the text and says why, in a live region that was there before', async () => {
    const h = await setup();
    expect(screen.getByRole('status').textContent).toBe('');
    h.setAck({ accepted: false, reason: 'turn-running' });
    await h.user.type(input(), 'again{Enter}');
    // The words, plus a ✗ hidden from assistive tech (not colour alone, M2-29 review).
    expect(screen.getByRole('status').textContent).toBe(`✗ ${t('chat.refused.turn-running')}`);
    expect(within(screen.getByRole('status')).getByText('✗').getAttribute('aria-hidden')).toBe('true');
    expect((input() as HTMLTextAreaElement).value).toBe('again');
  });
});

describe('chat bubble: ends with an error', () => {
  it('busy: the line, the code and a retry-after countdown (never a resend)', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    vi.useFakeTimers();
    h.pushStream({ requestId: id, kind: 'error', code: 'busy', say: t('line.maid.busy'), retryAfterS: 3 });
    expect(within(log()).getByText(t('line.maid.busy'))).toBeTruthy();
    expect(within(log()).getByText(t('chat.end.details', { code: 'busy' }))).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toBe('Можна спробувати знову через 3 с');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('timer').textContent).toBe('Можна спробувати знову через 2 с');
    // One tick per second (each re-render arms the next one).
    for (let i = 0; i < 2; i++)
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    expect(screen.getByRole('timer').textContent).toBe('Можна спробувати знову');
    expect(h.named('send')).toHaveLength(1);
  });

  it('model-unavailable points to settings / update, with no countdown', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    h.pushStream({
      requestId: lastSendId(h.named),
      kind: 'error',
      code: 'model-unavailable',
      say: null,
      retryAfterS: null,
    });
    expect(within(log()).getByText(t('chat.end.model-unavailable'))).toBeTruthy();
    expect(within(log()).getByText(t('chat.end.details', { code: 'model-unavailable' }))).toBeTruthy();
    expect(screen.queryByRole('timer')).toBeNull();
  });

  it('the end line is announced once, by the log (no nested alert), and the sent text comes back unsent', async () => {
    const h = await setup();
    await h.user.type(input(), 'is the disk full?{Enter}');
    expect((input() as HTMLTextAreaElement).value).toBe('');
    h.pushStream({ requestId: lastSendId(h.named), kind: 'error', code: 'offline', say: null, retryAfterS: null });
    expect(within(log()).getByText(t('chat.end.offline'))).toBeTruthy();
    expect(log().getAttribute('aria-busy')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(log().querySelector('[aria-live], [role="alert"], [role="status"]')).toBeNull();
    expect((input() as HTMLTextAreaElement).value).toBe('is the disk full?');
    expect(h.named('send')).toHaveLength(1);
  });

  it('user-facing ends carry no raw code; the rest show it only as a small detail', async () => {
    const h = await setup();
    for (const code of ['budget', 'no-provider', 'no-secrets', 'empty-clipboard'] as const) {
      await h.user.clear(input());
      await h.user.type(input(), 'q{Enter}');
      h.pushStream({ requestId: lastSendId(h.named), kind: 'error', code, say: null, retryAfterS: null });
      expect(within(log()).getByText(t(`chat.end.${code}`))).toBeTruthy();
      expect(within(log()).queryByText(new RegExp(code))).toBeNull();
    }
  });
});

describe('chat bubble: the way to settings (M2-23, chat:open-settings)', () => {
  it('the disabled card has a «Settings» button', async () => {
    const h = await setup(makeState({ status: { kind: 'disabled', reason: 'no-key' } }));
    await h.user.click(screen.getByRole('button', { name: t('chat.openSettings') }));
    expect(h.named('settings')).toEqual([['settings']]);
  });

  it('ends a settings change fixes carry the button; transient or self-made ends do not', async () => {
    const h = await setup();
    const withButton = ['auth', 'model-unavailable', 'no-provider', 'no-secrets', 'budget'] as const;
    const without = ['provider', 'offline', 'timeout', 'local-down', 'aborted', 'empty-clipboard'] as const;
    for (const code of [...withButton, ...without]) {
      await h.user.type(input(), 'q{Enter}');
      h.pushStream({ requestId: lastSendId(h.named), kind: 'error', code, say: null, retryAfterS: null });
    }
    const ends = [...withButton, ...without].map(
      (code) => within(log()).getByText(t(`chat.end.${code}`)).parentElement as HTMLElement,
    );
    ends.forEach((end, i) => {
      const button = within(end).queryByRole('button', { name: t('chat.openSettings') });
      expect(button !== null, String(i)).toBe(i < withButton.length);
    });
    await h.user.click(within(ends[0] as HTMLElement).getByRole('button', { name: t('chat.openSettings') }));
    expect(h.named('settings')).toHaveLength(1);
  });

  it('a «memory is full» trace line opens the memory editor (settings)', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    h.pushStream(
      { requestId: id, kind: 'start' },
      {
        requestId: id,
        kind: 'trace',
        traceId: 0,
        tool: 'remember_fact',
        source: 'builtin',
        state: 'full',
        ms: 3,
        factId: null,
      },
    );
    await h.user.click(within(log()).getByRole('button', { name: t('chat.trace.openMemory') }));
    expect(h.named('settings')).toEqual([['settings', 'memory']]);
  });
});

describe('chat bubble: disabled and disclosure', () => {
  it('disabled: the reason and where to fix it; input, send and chips are off', async () => {
    await setup(makeState({ status: { kind: 'disabled', reason: 'no-provider' } }));
    expect(screen.getByRole('heading', { name: t('chat.disabled.no-provider') })).toBeTruthy();
    expect(screen.getByText(t('line.maid.noProvider'))).toBeTruthy();
    expect(screen.getByText(t('chat.disabled.hint'))).toBeTruthy();
    expect(input()).toHaveProperty('disabled', true);
    for (const chip of within(screen.getByRole('group', { name: 'Швидкі питання' })).getAllByRole('button'))
      expect(chip.getAttribute('aria-disabled')).toBe('true');
  });

  it('disabled: focus starts on the card’s «Settings», and comes back there, never to the disabled input (M2-29)', async () => {
    await setup(makeState({ status: { kind: 'disabled', reason: 'no-key' } }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('chat.openSettings') }));
    cleanup();
    // Chat turns off while the user is in the input (a key removed in settings): focus leaves the disabled input.
    const h = await setup();
    expect(document.activeElement).toBe(input());
    h.pushState(makeState({ status: { kind: 'disabled', reason: 'no-key' } }));
    expect(input()).toHaveProperty('disabled', true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('chat.openSettings') }));
  });

  it('the key hint is one sentence with the keys in place (no fragments)', async () => {
    await setup();
    const hint = document.getElementById('chat-hint');
    expect(hint?.textContent).toBe('Enter надіслати · Shift+Enter новий рядок');
    expect(hint?.querySelectorAll('kbd')).toHaveLength(2);
  });

  it('disclosure: focus starts on the ack, nothing can be sent until it; the ack names the destination shown', async () => {
    const needed = makeState({
      status: { kind: 'enabled', disclosure: { kind: 'needed', destination: DESTINATION, dev: false } },
    });
    const h = await setup(needed);
    const card = screen.getByRole('group', { name: t('chat.disclosure.title') });
    expect(within(card).getByText(DESTINATION)).toBeTruthy();
    const ack = within(card).getByRole('button', { name: t('chat.disclosure.ack') });
    expect(document.activeElement).toBe(ack);
    await h.user.type(input(), 'hi{Enter}');
    expect(h.named('send')).toEqual([]);
    expect(screen.getByRole('button', { name: 'Надіслати' }).getAttribute('aria-disabled')).toBe('true');
    for (const chip of within(screen.getByRole('group', { name: 'Швидкі питання' })).getAllByRole('button'))
      expect(chip.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(ack);
    expect(h.named('ack')).toEqual([['ack', DESTINATION, false]]);
    expect(within(card).queryByText(t('chat.disclosure.dev'))).toBeNull();
    h.pushState(makeState());
    expect(screen.queryByRole('group', { name: t('chat.disclosure.title') })).toBeNull();
    // The card (and its focused button) is gone: focus returns to the input, where the text still waits.
    expect(document.activeElement).toBe(input());
    expect((input() as HTMLTextAreaElement).value).toBe('hi');
  });

  it('disclosure with a dev feature on: the card names the dev data and the ack says it was shown (M4-15)', async () => {
    const h = await setup(
      makeState({ status: { kind: 'enabled', disclosure: { kind: 'needed', destination: DESTINATION, dev: true } } }),
    );
    const card = screen.getByRole('group', { name: t('chat.disclosure.title') });
    expect(within(card).getByText(t('chat.disclosure.body'))).toBeTruthy();
    expect(within(card).getByText(t('chat.disclosure.dev'))).toBeTruthy();
    // One item per kind of dev data (M4-24: a list, not a dense paragraph).
    expect(
      within(card)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(
      (
        [
          'chat.disclosure.dev.ciLog',
          'chat.disclosure.dev.ciNames',
          'chat.disclosure.dev.branch',
          'chat.disclosure.dev.changes',
          'chat.disclosure.dev.lastEvent',
        ] as const
      ).map((key) => t(key)),
    );
    await h.user.click(within(card).getByRole('button', { name: t('chat.disclosure.ack') }));
    expect(h.named('ack')).toEqual([['ack', DESTINATION, true]]);
  });

  it('disclosure: a card scrolled down opens at its top, the ack focused without scrolling it (M4-24)', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    const h = await setup(makeState({ mode: 'notice' }));
    const card = (): HTMLElement => screen.getByRole('group', { name: t('chat.disclosure.title') });
    h.pushState(
      makeState({ status: { kind: 'enabled', disclosure: { kind: 'needed', destination: DESTINATION, dev: true } } }),
    );
    expect(card().scrollTop).toBe(0);
    const ack = within(card()).getByRole('button', { name: t('chat.disclosure.ack') });
    expect(document.activeElement).toBe(ack);
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
    focus.mockRestore();
  });

  it('disclosure: a request main started (tray «explain») is held until the ack, then streams', async () => {
    const h = await setup(
      makeState({ status: { kind: 'enabled', disclosure: { kind: 'needed', destination: DESTINATION, dev: false } } }),
    );
    h.pushStream({ requestId: 'tray-2', kind: 'start' });
    expect(within(log()).getByText(t('chat.disclosure.held'))).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: t('chat.disclosure.ack') }));
    h.pushState(makeState());
    h.pushStream({ requestId: 'tray-2', kind: 'delta', text: 'Hello' });
    expect(within(log()).getByText('Hello')).toBeTruthy();
  });
});

describe('chat bubble: tool trace', () => {
  const trace = (id: string, over: Partial<Extract<Stream, { kind: 'trace' }>>): Stream => ({
    requestId: id,
    kind: 'trace',
    traceId: 0,
    tool: 'get_disk_usage',
    source: 'builtin',
    state: 'running',
    ms: null,
    factId: null,
    ...over,
  });

  it('every status has a visible line', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    const finished = ['denied', 'unavailable', 'duplicate', 'secret', 'full', 'not-stored'] as const;
    h.pushStream(
      { requestId: id, kind: 'start' },
      trace(id, { traceId: 0 }),
      trace(id, { traceId: 1, state: 'ok', ms: 400 }),
      ...finished.map((state, i) => trace(id, { traceId: i + 2, tool: 'remember_fact', state, ms: 1 })),
    );
    const lines = within(log()).getAllByRole('listitem');
    expect(lines).toHaveLength(2 + finished.length);
    expect(lines[0]?.textContent).toContain(t('chat.trace.running'));
    // A readable tool name; the raw id only in the tooltip.
    expect(lines[0]?.textContent).toContain(t('chat.tool.get_disk_usage'));
    expect(lines[0]?.textContent).not.toContain('get_disk_usage');
    expect(within(lines[0] as HTMLElement).getByTitle('get_disk_usage').textContent).toBe(
      t('chat.tool.get_disk_usage'),
    );
    expect(lines[2]?.textContent).toContain(t('chat.tool.remember_fact'));
    expect(lines[1]?.textContent).toContain('✓ 0,4 с');
    finished.forEach((state, i) => {
      expect(lines[i + 2]?.textContent).toContain(t(`chat.trace.${state}`));
    });
  });

  it('a call under 100 ms reads «< 0,1 с», not «0,0 с»', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    h.pushStream(
      { requestId: id, kind: 'start' },
      trace(id, { traceId: 0, state: 'ok', ms: 3 }),
      trace(id, { traceId: 1, state: 'ok', ms: 99 }),
      trace(id, { traceId: 2, state: 'ok', ms: 100 }),
    );
    const lines = within(log()).getAllByRole('listitem');
    expect(lines.map((line) => line.textContent.includes('✓ < 0,1 с'))).toEqual([true, true, false]);
    expect(lines[2]?.textContent).toContain('✓ 0,1 с');
    expect(within(log()).queryByText(/0,0/)).toBeNull();
  });

  it('a saved fact has Undo: it calls main with the fact id and shows the result', async () => {
    const h = await setup();
    await h.user.type(input(), 'remember I use vim{Enter}');
    const id = lastSendId(h.named);
    h.pushStream(
      { requestId: id, kind: 'start' },
      trace(id, { tool: 'remember_fact', state: 'ok', ms: 12, factId: 42 }),
    );
    await h.user.click(within(log()).getByRole('button', { name: 'Повернути' }));
    expect(h.named('undo')).toEqual([['undo', 42]]);
    expect(within(log()).getByText('повернуто')).toBeTruthy();
    expect(within(log()).queryByRole('button', { name: 'Повернути' })).toBeNull();
  });

  it('a failed undo says so', async () => {
    const h = await setup();
    h.setUndone(false);
    await h.user.type(input(), 'x{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' }, trace(id, { tool: 'remember_fact', state: 'ok', ms: 1, factId: 7 }));
    await h.user.click(within(log()).getByRole('button', { name: 'Повернути' }));
    expect(within(log()).getByText('не вдалося повернути')).toBeTruthy();
  });
});

describe('chat store: chips in a disabled chat (M4-25 finding 6)', () => {
  it('chip(explain-ci) reaches main; any other chip is not sent', async () => {
    const fake = fakeApi(makeState({ ciFailure: true, status: { kind: 'disabled', reason: 'no-provider' } }));
    const chat = createChat({
      api: fake.api,
      newId: () => 'r1',
      schedule: (f) => {
        f();
      },
    });
    const off = chat.actions.connect();
    await Promise.resolve();
    chat.actions.chip('slow');
    chat.actions.chip('explain-clipboard');
    expect(fake.named('chip')).toEqual([]);
    chat.actions.chip('explain-ci');
    expect(fake.named('chip')).toEqual([['chip', 'r1', 'explain-ci']]);
    off();
  });
});

describe('chat store: stream batching', () => {
  it('applies stream messages once per frame, and a state push first applies what is queued', async () => {
    const fake = fakeApi();
    const frames: (() => void)[] = [];
    const chat = createChat({ api: fake.api, newId: () => 'r1', schedule: (f) => frames.push(f) });
    const off = chat.actions.connect();
    await Promise.resolve();
    fake.pushStream({ requestId: 'tray', kind: 'start' }, { requestId: 'tray', kind: 'delta', text: 'a' });
    expect(chat.store.getState().turns).toEqual([]);
    expect(frames).toHaveLength(1);
    frames[0]?.();
    expect(chat.store.getState().turns[0]?.text).toBe('a');
    fake.pushStream({ requestId: 'tray', kind: 'delta', text: 'b' });
    fake.pushState(makeState({ side: 'left' }));
    expect(chat.store.getState().turns[0]?.text).toBe('ab');
    off();
  });
});

describe('chat bubble: dev notices (M4-17)', () => {
  const QUOTE = { id: 'n1', notice: { kind: 'quote', text: 'Тести зелені, <b>можна</b> мерджити.' } } as const;

  it('notice mode: the newest notice alone, an agent quote tagged «Claude Code» as plain text, no composer, no focus', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice({ id: 'n0', notice: { kind: 'line', say: 'Стара лінія' } }, QUOTE);
    const status = screen.getByRole('status');
    expect(within(status).getByText('Claude Code')).toBeTruthy();
    // Plain text: the markup is shown as typed, never parsed.
    expect(within(status).getByText('Тести зелені, <b>можна</b> мерджити.')).toBeTruthy();
    expect(screen.queryByText('Стара лінія')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('log')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('notice mode: hover / leave and window focus / blur are reported to main; the close button closes', async () => {
    // A window shown inactive has no focus until the user clicks it.
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(QUOTE);
    const root = screen.getByRole('region', { name: 'Сповіщення' }).parentElement ?? document.body;
    fireEvent.mouseEnter(root);
    fireEvent.mouseLeave(root);
    focused.mockReturnValue(true);
    fireEvent.focus(window);
    // Focused: leaving with the mouse still holds it.
    fireEvent.mouseEnter(root);
    fireEvent.mouseLeave(root);
    focused.mockReturnValue(false);
    fireEvent.blur(window);
    expect(h.named('notice-hold').map((c) => c[1])).toEqual([true, false, true, true, true, false]);
    focused.mockRestore();
    await h.user.click(screen.getByRole('button', { name: t('chat.close') }));
    expect(h.named('close')).toHaveLength(1);
  });

  it('open bubble: each kind lands in the log as a card (CI names, notify level, handoff title)', async () => {
    const h = await setup();
    h.pushNotice(
      { id: 'a', notice: { kind: 'ci-red', say: null, workflow: 'CI', job: 'check', step: 'pnpm test' } },
      { id: 'b', notice: { kind: 'ci-red', say: 'Червоне!', workflow: null, job: null, step: null } },
      { id: 'c', notice: { kind: 'notify', level: 'warn', title: 'Потрібен дозвіл' } },
      { id: 'd', notice: { kind: 'handoff-taken', say: null, title: 'Тести для notices' } },
      { id: 'e', notice: { kind: 'line', say: 'CI знову зелений.' } },
    );
    const inLog = within(log());
    expect(
      inLog.getByText(t('chat.ci.redNamedStep', { workflow: 'CI', job: 'check', step: 'pnpm test' })),
    ).toBeTruthy();
    expect(inLog.getByText('Червоне!')).toBeTruthy();
    // An unread workflow name is left out, never «без назви» in quotes (M4-24).
    expect(inLog.getByText(t('chat.ci.redAnon'))).toBeTruthy();
    expect(inLog.getByText(`Claude Code · ${t('chat.notice.notify.warn')}`)).toBeTruthy();
    expect(inLog.getByText('Потрібен дозвіл')).toBeTruthy();
    expect(inLog.getByText(t('chat.notice.handoffTaken', { title: 'Тести для notices' }))).toBeTruthy();
    expect(inLog.getByText('CI знову зелений.')).toBeTruthy();
    expect(inLog.getAllByRole('group', { name: /^Сповіщення від/ })).toHaveLength(5);
    // Each card is named by its source (M4-24): the watcher, Claude Code, the character.
    const names = inLog.getAllByRole('group', { name: /^Сповіщення від/ }).map((g) => g.getAttribute('aria-label'));
    expect(names).toEqual([
      t('chat.notice.by', { source: 'CI' }),
      t('chat.notice.by', { source: 'CI' }),
      t('chat.notice.by', { source: 'Claude Code' }),
      t('chat.notice.by', { source: 'Claude Code' }),
      t('chat.notice.by', { source: t('character.maid.name') }),
    ]);
    // The same id twice is one card; «new chat» clears them.
    h.pushNotice({ id: 'e', notice: { kind: 'line', say: 'CI знову зелений.' } });
    expect(inLog.getAllByRole('group', { name: /^Сповіщення від/ })).toHaveLength(5);
    await h.user.click(screen.getByRole('button', { name: t('chat.new') }));
    expect(within(log()).queryAllByRole('group', { name: /^Сповіщення від/ })).toHaveLength(0);
  });

  it('notice mode: the status region is there before its card (so the card is announced), then filled', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    h.pushNotice(QUOTE);
    expect(screen.getByRole('status')).toBe(status);
    expect(within(status).getByText(QUOTE.notice.text)).toBeTruthy();
  });

  it('notice mode: a window blur forgets the hover (released unless focused), so an old hover never sticks', async () => {
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(QUOTE);
    const root = screen.getByRole('region', { name: 'Сповіщення' }).parentElement ?? document.body;
    fireEvent.mouseEnter(root);
    fireEvent.blur(window);
    // A state push (main re-sided it) forgets it too: the focus report that follows says what holds now.
    fireEvent.mouseEnter(root);
    h.pushState(makeState({ mode: 'notice', side: 'left' }));
    fireEvent.focus(window);
    expect(h.named('notice-hold').map((c) => c[1])).toEqual([true, false, true, false]);
    focused.mockRestore();
  });

  it('notice mode: the card is measured and its height reported to main (on change only); past the cap the main text is clamped', async () => {
    const box = { bubble: 150, client: 80, scroll: 80, fit: 60 };
    const height = (el: Element): number =>
      el.tagName === 'SECTION' ? box.bubble : el.hasAttribute('data-fit') ? box.fit : 0;
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return height(this);
    });
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'status' ? box.client : 0;
    });
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'status' ? box.scroll : 0;
    });
    const real = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      const style = real(el);
      const over: Record<string, string> = { lineHeight: '20px', paddingTop: '3px', paddingBottom: '12px' };
      // The real declaration answers the rest (read on itself: its getters check what they are called on).
      return new Proxy(style, {
        get: (target, prop) => {
          if (typeof prop === 'string' && prop in over) return over[prop];
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
        },
      });
    });
    try {
      const h = await setup(makeState({ mode: 'notice' }));
      h.pushNotice(QUOTE);
      expect(h.named('notice-size').map((c) => c[1])).toEqual([150 + 15]);
      // A taller card: the full content (the body's scroll height), reported as is; main clamps the window.
      box.scroll = 400;
      box.fit = 300;
      h.pushNotice({ id: 'n2', notice: { kind: 'quote', text: 'довга цитата' } });
      const sizes = h.named('notice-size').map((c) => c[1]);
      expect(sizes.at(-1)).toBe(150 - 80 + 400 + 15);
      // Over the cap by 245 px: the quote keeps floor((300 - 245) / 20) = 2 lines.
      const quote = within(screen.getByRole('status')).getByText('довга цитата');
      expect(quote.className).toContain('clamped');
      expect(new Set(sizes).size).toBe(sizes.length);
    } finally {
      offset.mockRestore();
      client.mockRestore();
      scroll.mockRestore();
      computed.mockRestore();
    }
  });

  it('a notice bubble that becomes the chat focuses the input', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    expect(document.activeElement).toBe(document.body);
    h.pushState(makeState({ mode: 'chat' }));
    expect(document.activeElement).toBe(input());
  });
});

describe('chat bubble: notice cards (M4-18)', () => {
  const CI = (id: string, workflow: string) =>
    ({ id, notice: { kind: 'ci-red', say: null, workflow, job: 'check', step: null } }) as const;

  it('the newest CI card carries «Чому червоний?» → explain-ci; busy while a turn runs; older CI cards have none', async () => {
    const h = await setup(makeState({ ciFailure: true }));
    h.pushNotice(CI('a', 'Old'), CI('b', 'New'));
    const cards = within(log()).getAllByRole('group', { name: /^Сповіщення від/ });
    expect(within(cards[0] as HTMLElement).queryByRole('button')).toBeNull();
    const chip = within(cards[1] as HTMLElement).getByRole('button', { name: t('chat.chip.explainCi') });
    expect(within(cards[1] as HTMLElement).getByText('CI')).toBeTruthy();
    await h.user.click(chip);
    expect(h.named('chip')).toEqual([['chip', expect.any(String), 'explain-ci']]);
    // Its turn runs: the chip is busy (focus kept), a second press sends nothing.
    h.pushStream({ requestId: String(h.named('chip')[0]?.[1]), kind: 'start' });
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(chip);
    expect(h.named('chip')).toHaveLength(1);
  });

  it('without a provider the chip still sends (main answers with its template), the other chips stay off (M4-25)', async () => {
    const h = await setup(makeState({ ciFailure: true, status: { kind: 'disabled', reason: 'no-provider' } }));
    h.pushNotice(CI('a', 'CI'));
    const chip = screen.getByRole('button', { name: t('chat.chip.explainCi') });
    expect(chip.getAttribute('aria-disabled')).toBeNull();
    for (const other of within(screen.getByRole('group', { name: 'Швидкі питання' })).getAllByRole('button')) {
      expect(other.getAttribute('aria-disabled')).toBe('true');
      await h.user.click(other);
    }
    expect(h.named('chip')).toEqual([]);
    await h.user.click(chip);
    expect(h.named('chip')).toEqual([['chip', expect.any(String), 'explain-ci']]);
  });

  it('in a disabled chat the CI chip says it answers without AI (described by, its name unchanged)', async () => {
    const h = await setup(makeState({ ciFailure: true, status: { kind: 'disabled', reason: 'no-secrets' } }));
    h.pushNotice(CI('a', 'CI'));
    const chip = screen.getByRole('button', { name: t('chat.chip.explainCi') });
    const hint = screen.getByText(t('chat.chip.explainCiTemplate'));
    const describedBy = chip.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(hint.id).toBe(describedBy);
    expect(chip.textContent).toBe(t('chat.chip.explainCi'));
  });

  it('an enabled chat shows no «no AI» hint on the CI chip', async () => {
    const h = await setup(makeState({ ciFailure: true }));
    h.pushNotice(CI('a', 'CI'));
    expect(screen.queryByText(t('chat.chip.explainCiTemplate'))).toBeNull();
    const chip = screen.getByRole('button', { name: t('chat.chip.explainCi') });
    expect(chip.getAttribute('aria-describedby')).toBeNull();
  });

  it.each([
    ['no-provider', 'chat.end.no-provider'],
    ['no-secrets', 'chat.end.no-secrets'],
    ['budget', 'chat.end.budget'],
  ] as const)('the ciRed template ending %s: the say, its end line and «Settings», no retry', async (code, label) => {
    const h = await setup(makeState({ ciFailure: true, status: { kind: 'disabled', reason: 'no-provider' } }));
    h.pushNotice(CI('a', 'CI'));
    await h.user.click(screen.getByRole('button', { name: t('chat.chip.explainCi') }));
    const id = String(h.named('chip')[0]?.[1]);
    h.pushStream(
      { requestId: id, kind: 'start' },
      { requestId: id, kind: 'error', code, say: 'Впав «check».', retryAfterS: null },
    );
    expect(within(log()).getByText('Впав «check».')).toBeTruthy();
    const end = within(log()).getByText(t(label)).parentElement as HTMLElement;
    expect(
      within(end)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([t('chat.openSettings')]);
    // The chip is free again (no turn runs): pressing it asks main again, nothing replays on its own.
    expect(h.named('chip')).toHaveLength(1);
  });

  it('the ciNone template is a plain answer: no end line, no buttons', async () => {
    const h = await setup(makeState({ ciFailure: true, status: { kind: 'disabled', reason: 'no-provider' } }));
    h.pushNotice(CI('a', 'CI'));
    await h.user.click(screen.getByRole('button', { name: t('chat.chip.explainCi') }));
    const id = String(h.named('chip')[0]?.[1]);
    h.pushStream(
      { requestId: id, kind: 'start' },
      { requestId: id, kind: 'done', messageId: null, say: t('line.maid.ciNone'), emotion: 'neutral', action: null },
    );
    const answer = within(log()).getByText(t('line.maid.ciNone'));
    expect(answer).toBeTruthy();
    expect(within(log()).queryByRole('button', { name: t('chat.openSettings') })).toBeNull();
  });

  it('the chip shows only while main holds the failure (a green run or a restart clears it, M4-24)', async () => {
    const h = await setup(makeState({ ciFailure: false }));
    h.pushNotice(CI('a', 'CI'));
    expect(screen.queryByRole('button', { name: t('chat.chip.explainCi') })).toBeNull();
    h.pushState(makeState({ ciFailure: true }));
    expect(screen.getByRole('button', { name: t('chat.chip.explainCi') })).toBeTruthy();
    h.pushState(makeState({ ciFailure: false }));
    expect(screen.queryByRole('button', { name: t('chat.chip.explainCi') })).toBeNull();
  });

  it('notice mode: the CI card has no chip (no chat to answer in)', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(CI('a', 'CI'));
    expect(screen.queryByRole('button', { name: t('chat.chip.explainCi') })).toBeNull();
  });

  it('notify names its level in the source tag; handoff-taken marks it done with ✓', async () => {
    const h = await setup();
    h.pushNotice(
      { id: 'n', notice: { kind: 'notify', level: 'error', title: 'Збірка впала' } },
      { id: 'h', notice: { kind: 'handoff-taken', say: null, title: 'Тести' } },
    );
    expect(
      within(log()).getByText(t('chat.notice.source.notify', { level: t('chat.notice.notify.error') })),
    ).toBeTruthy();
    expect(within(log()).getByText(t('chat.notice.handoffTaken', { title: 'Тести' })).textContent).toContain('✓');
  });

  it('time order: notices sit among the turns as they came, also once the turn is stored history', async () => {
    const h = await setup();
    h.pushNotice({ id: 'n1', notice: { kind: 'line', say: 'Перша' } });
    await h.user.type(input(), 'питання{Enter}');
    const id = lastSendId(h.named);
    h.pushStream({ requestId: id, kind: 'start' });
    h.pushNotice({ id: 'n2', notice: { kind: 'line', say: 'Посеред відповіді' } });
    h.pushStream({ requestId: id, kind: 'done', messageId: 2, say: 'Відповідь', emotion: 'neutral', action: null });
    h.pushNotice({ id: 'n3', notice: { kind: 'line', say: 'Після' } });
    const order = (): string[] =>
      ['Перша', 'питання', 'Відповідь', 'Посеред відповіді', 'Після'].sort((a, b) => {
        const text = log().textContent;
        return text.indexOf(a) - text.indexOf(b);
      });
    expect(order()).toEqual(['Перша', 'питання', 'Відповідь', 'Посеред відповіді', 'Після']);
    // Main stores the turn: it is history now, and the notices keep their places around it.
    h.pushState(
      makeState({
        history: [
          { id: 1, role: 'user', text: 'питання' },
          { id: 2, role: 'assistant', text: 'Відповідь' },
        ],
      }),
    );
    expect(order()).toEqual(['Перша', 'питання', 'Відповідь', 'Посеред відповіді', 'Після']);
  });

  it('dev tool traces show their readable names (get_ci_failure, get_dev_status, draft_handoff)', async () => {
    const h = await setup();
    await h.user.type(input(), 'q{Enter}');
    const id = lastSendId(h.named);
    const tools = ['get_ci_failure', 'get_dev_status', 'draft_handoff'] as const;
    h.pushStream(
      { requestId: id, kind: 'start' },
      ...tools.map((tool, traceId): Stream => ({
        requestId: id,
        kind: 'trace',
        traceId,
        tool,
        source: 'builtin',
        state: 'ok',
        ms: 120,
        factId: null,
      })),
    );
    for (const tool of tools) expect(within(log()).getByTitle(tool).textContent).toBe(t(`chat.tool.${tool}`));
  });
});

describe('chat bubble: the first-run welcome (M-DIST MD-07)', () => {
  const WELCOME = { id: 'w1', notice: { kind: 'welcome', say: 'Привіт. Я тут, щоб полегшити справи.' } } as const;

  it('notice mode: the character’s line, the title, three hint rows and the AI row, as plain text, no focus', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(WELCOME);
    const status = screen.getByRole('status');
    expect(within(status).getByText(WELCOME.notice.say)).toBeTruthy();
    expect(within(status).getByText(t('chat.notice.welcome.title'))).toBeTruthy();
    expect(
      within(status)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([t('chat.notice.welcome.menu'), t('chat.notice.welcome.chat'), t('chat.notice.welcome.tray')]);
    expect(within(status).getByText(t('chat.notice.welcome.ai'))).toBeTruthy();
    // Named after the character, like its other lines.
    expect(within(status).getByRole('group').getAttribute('aria-label')).toBe(
      t('chat.notice.by', { source: screen.getByRole('heading', { level: 1 }).textContent }),
    );
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('keyboard focus inside the card holds it like a hover; moving between its controls keeps it (MD-08 review)', async () => {
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(WELCOME);
    const close = screen.getByRole('button', { name: t('chat.close') });
    const settings = screen.getByRole('button', { name: t('chat.openSettings') });
    fireEvent.focusIn(close);
    // Focus moves from «close» to «Налаштування»: still inside, the hold stays.
    fireEvent.focusOut(close, { relatedTarget: settings });
    fireEvent.focusIn(settings);
    // Focus leaves the card: released.
    fireEvent.focusOut(settings, { relatedTarget: null });
    expect(h.named('notice-hold').map((c) => c[1])).toEqual([true, true, false]);
    focused.mockRestore();
  });

  it('the hint list is named by the card heading', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(WELCOME);
    expect(screen.getByRole('list', { name: t('chat.notice.welcome.title') })).toBeTruthy();
  });

  it('a welcome card taller than the dev cap (MD-08): its line is never clamped, the full height goes to main', async () => {
    const box = { bubble: 150, client: 80, scroll: 400 };
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'SECTION' ? box.bubble : 200;
    });
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'status' ? box.client : 0;
    });
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'status' ? box.scroll : 0;
    });
    const real = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      const style = real(el);
      return new Proxy(style, {
        get: (target, prop) => {
          if (prop === 'lineHeight') return '20px';
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
        },
      });
    });
    try {
      const h = await setup(makeState({ mode: 'notice' }));
      h.pushNotice(WELCOME);
      const natural = box.bubble - box.client + box.scroll;
      expect(natural).toBeGreaterThan(CHAT_NOTICE.maxDip);
      expect(h.named('notice-size').map((c) => c[1])).toEqual([natural]);
      const line = within(screen.getByRole('status')).getByText(WELCOME.notice.say);
      expect(line.className).not.toContain('clamped');
      expect(line.style.getPropertyValue('-webkit-line-clamp')).toBe('');
    } finally {
      offset.mockRestore();
      client.mockRestore();
      scroll.mockRestore();
      computed.mockRestore();
    }
  });

  it('«Налаштування» on the card opens the settings (chat:open-settings), no new channel', async () => {
    const h = await setup(makeState({ mode: 'notice' }));
    h.pushNotice(WELCOME);
    await h.user.click(within(screen.getByRole('status')).getByRole('button', { name: t('chat.openSettings') }));
    expect(h.named('settings')).toHaveLength(1);
  });

  it('the chat hint names the chat hotkey main binds, in both languages', () => {
    const shown = HOTKEYS.chat.replace('Control', 'Ctrl');
    expect(createTranslator('uk')('chat.notice.welcome.chat')).toContain(shown);
    expect(createTranslator('en')('chat.notice.welcome.chat')).toContain(shown);
  });

  it('uk says «ШІ», not «AI»', () => {
    expect(createTranslator('uk')('chat.notice.welcome.ai')).toContain('ШІ');
    expect(createTranslator('uk')('chat.notice.welcome.ai')).not.toContain('AI');
  });
});

describe('chat bubble: handoff card (M4-18)', () => {
  const DRAFT = {
    state: 'draft',
    draftId: '6f1c2c1e-0d3a-4b8e-9f00-1a2b3c4d5e6f',
    title: 'Дописати тести',
    body: 'Покрити notices.ts: <script>x</script> лишається текстом.',
    tainted: false,
  } as const;
  /** The first handoff card in the log. */
  const card = (): HTMLElement =>
    within(log()).getAllByRole('group', { name: t('chat.handoff.title') })[0] as HTMLElement;
  const field = (name: 'title' | 'body'): HTMLInputElement =>
    within(card()).getByRole('textbox', { name: t(`chat.handoff.field.${name}`) });

  it('a draft: editable plain-text title and body; «Передати» sends the edited text, then the ready line', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    expect(field('body').value).toBe(DRAFT.body);
    expect(card().querySelector('script')).toBeNull();
    expect(within(card()).queryByText(t('chat.handoff.tainted'))).toBeNull();
    await h.user.clear(field('title'));
    await h.user.type(field('title'), 'Нова назва');
    await h.user.click(within(card()).getByRole('button', { name: t('chat.handoff.transfer') }));
    expect(h.named('transfer')).toEqual([['transfer', DRAFT.draftId, 'Нова назва', DRAFT.body]]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(card()).queryByRole('textbox')).toBeNull();
    expect(within(card()).getByText('Нова назва')).toBeTruthy();
    expect(within(card()).getByText(t('chat.handoff.state.ready'))).toBeTruthy();
    // The pressed button went away: focus goes home.
    expect(document.activeElement).toBe(input());
    // Claude Code takes it (by the queue row's id).
    h.pushHandoff({ state: 'taken', handoffId: 7 });
    expect(within(card()).getByText(t('chat.handoff.state.taken'))).toBeTruthy();
  });

  it('tainted: the badge and the hint describe the card', async () => {
    const h = await setup();
    h.pushHandoff({ ...DRAFT, tainted: true });
    expect(within(card()).getByText(t('chat.handoff.tainted'))).toBeTruthy();
    const hint = within(card()).getByText(t('chat.handoff.taintedHint'));
    expect(card().getAttribute('aria-describedby')).toContain(hint.id);
  });

  it('pending: «Передаю…», one call only; a refusal keeps the draft with its message (fields marked for secret)', async () => {
    const h = await setup();
    let answer: (value: Awaited<ReturnType<ChatApi['transferHandoff']>>) => void = () => undefined;
    h.setTransfer(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    h.pushHandoff(DRAFT);
    const send = within(card()).getByRole('button', { name: t('chat.handoff.transfer') });
    await h.user.click(send);
    const pending = within(card()).getByRole('button', { name: t('chat.handoff.transferring') });
    expect(pending.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(pending);
    expect(h.named('transfer')).toHaveLength(1);
    await act(async () => {
      answer({ ok: true, data: { ok: false, code: 'secret' } });
      await Promise.resolve();
    });
    const error = within(card()).getByText(t('chat.handoff.error.secret'));
    expect(card().getAttribute('aria-describedby')).toContain(error.parentElement?.id ?? error.id);
    expect(field('body').getAttribute('aria-invalid')).toBe('true');
    // The IPC call itself failing: the generic line.
    h.setTransfer(() => Promise.resolve({ ok: false, code: 'rate-limited' }));
    await h.user.click(within(card()).getByRole('button', { name: t('chat.handoff.transfer') }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(card()).getByText(t('chat.handoff.error.failed'))).toBeTruthy();
    expect(field('body').getAttribute('aria-invalid')).toBeNull();
  });

  it.each(['unknown-draft', 'queue-full', 'invalid', 'not-stored', 'disabled'] as const)(
    'refusal %s shows its own line',
    async (code) => {
      const h = await setup();
      h.setTransfer(() => ok({ ok: false, code }));
      h.pushHandoff(DRAFT);
      await h.user.click(within(card()).getByRole('button', { name: t('chat.handoff.transfer') }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(within(card()).getByText(t(`chat.handoff.error.${code}`))).toBeTruthy();
    },
  );

  it('a blank title or task cannot be sent; «Скасувати» cancels (main told), the card ends', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    await h.user.clear(field('title'));
    const send = within(card()).getByRole('button', { name: t('chat.handoff.transfer') });
    expect(send.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(send);
    expect(h.named('transfer')).toEqual([]);
    await h.user.click(within(card()).getByRole('button', { name: t('chat.handoff.cancel') }));
    expect(h.named('cancel-handoff')).toEqual([['cancel-handoff', DRAFT.draftId]]);
    expect(within(card()).getByText(t('chat.handoff.state.cancelled'))).toBeTruthy();
    expect(within(card()).queryByRole('button')).toBeNull();
  });

  it('keyboard: Tab walks title → task → «Передати» → «Скасувати»; Enter on «Передати» sends', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    act(() => {
      field('title').focus();
    });
    await h.user.tab();
    expect(document.activeElement).toBe(field('body'));
    await h.user.tab();
    expect(document.activeElement).toBe(within(card()).getByRole('button', { name: t('chat.handoff.transfer') }));
    await h.user.tab();
    expect(document.activeElement).toBe(within(card()).getByRole('button', { name: t('chat.handoff.cancel') }));
    await h.user.tab({ shift: true });
    await h.user.keyboard('{Enter}');
    expect(h.named('transfer')).toHaveLength(1);
  });

  it('Ctrl+Enter in a field hands it off with the edited text; the shortcuts hint describes both fields', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    const hint = within(card()).getByText((_, el) => el?.id.endsWith('-shortcuts') === true);
    expect(hint.textContent).toBe('Ctrl+Enter передати · Esc вийти з поля');
    for (const name of ['title', 'body'] as const) expect(field(name).getAttribute('aria-describedby')).toBe(hint.id);
    await h.user.type(field('body'), ' Ще рядок.');
    await h.user.keyboard('{Control>}{Enter}{/Control}');
    expect(h.named('transfer')).toEqual([['transfer', DRAFT.draftId, DRAFT.title, `${DRAFT.body} Ще рядок.`]]);
  });

  it('Ctrl+Enter transfers once on a held key: auto-repeats do not resend', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    fireEvent.keyDown(field('body'), { key: 'Enter', ctrlKey: true, repeat: true });
    expect(h.named('transfer')).toEqual([]);
    fireEvent.keyDown(field('body'), { key: 'Enter', ctrlKey: true });
    expect(h.named('transfer')).toHaveLength(1);
  });

  it('AltGr+Enter (Ctrl+Alt on Windows) does not transfer', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    await h.user.click(field('body'));
    await h.user.keyboard('{Control>}{Alt>}{Enter}{/Alt}{/Control}');
    fireEvent.keyDown(field('title'), { key: 'Enter', ctrlKey: true, altKey: true });
    expect(h.named('transfer')).toEqual([]);
  });

  it('Esc in an edited field only leaves it (the edits stay, the bubble stays); the next Esc closes', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    await h.user.type(field('title'), '!');
    await h.user.keyboard('{Escape}');
    expect(h.named('close')).toEqual([]);
    expect(document.activeElement).not.toBe(field('title'));
    expect(field('title').value).toBe(`${DRAFT.title}!`);
    await h.user.keyboard('{Escape}');
    expect(h.named('close')).toHaveLength(1);
  });

  it('Esc in an unedited field closes the bubble as anywhere else', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    act(() => {
      field('body').focus();
    });
    await h.user.keyboard('{Escape}');
    expect(h.named('close')).toHaveLength(1);
  });

  it('a draft that arrives out of view offers «Нова чернетка», which scrolls to it and focuses its title', async () => {
    // The log shows 0..300; cards sit below it until scrolled into view.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const top = this.getAttribute('role') === 'log' ? 0 : this.dataset.showTop === undefined ? 0 : 400;
      const height = this.getAttribute('role') === 'log' ? 300 : 100;
      return DOMRect.fromRect({ x: 0, y: top, width: 400, height });
    });
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrolled;
    try {
      const h = await setup();
      h.pushHandoff(DRAFT);
      const jump = screen.getByRole('button', { name: t('chat.handoff.jump') });
      // Outside the log: the log announces cards, not this control.
      expect(log().contains(jump)).toBe(false);
      await h.user.click(jump);
      expect(scrolled).toHaveBeenCalledWith({ block: 'start' });
      expect(document.activeElement).toBe(field('title'));
      // In view now: the chip goes, and a seen draft never brings it back.
      rect.mockImplementation(() => DOMRect.fromRect({ x: 0, y: 0, width: 400, height: 100 }));
      fireEvent.scroll(log());
      expect(screen.queryByRole('button', { name: t('chat.handoff.jump') })).toBeNull();
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('a draft in view on arrival offers no chip', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT);
    expect(screen.queryByRole('button', { name: t('chat.handoff.jump') })).toBeNull();
  });

  it('main moves it on: a repeated draft keeps the edits; expired and withdrawn end it; «new chat» clears it', async () => {
    const h = await setup();
    h.pushHandoff(DRAFT, { ...DRAFT, draftId: '7f1c2c1e-0d3a-4b8e-9f00-1a2b3c4d5e6f', title: 'Друга' });
    await h.user.type(field('title'), '!');
    h.pushHandoff(DRAFT);
    expect(field('title').value).toBe(`${DRAFT.title}!`);
    h.pushHandoff({ state: 'expired', draftId: DRAFT.draftId });
    expect(within(card()).getByText(t('chat.handoff.state.expired'))).toBeTruthy();
    h.pushHandoff({ state: 'ready', draftId: '7f1c2c1e-0d3a-4b8e-9f00-1a2b3c4d5e6f', handoffId: 3 });
    h.pushHandoff({ state: 'withdrawn', handoffId: 3 });
    expect(within(log()).getByText(t('chat.handoff.state.withdrawn'))).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: t('chat.new') }));
    expect(within(log()).queryAllByRole('group', { name: t('chat.handoff.title') })).toHaveLength(0);
  });
});
