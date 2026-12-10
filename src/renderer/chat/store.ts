// The chat bubble's Zustand store (plan M2-21, rules/ui.md): the view reducer (`view.ts`) fed only by `chat:state` /
// `chat:stream` (and `chat:get-state` once on connect) plus the user's actions, which call the typed preload API.
// Stream messages are queued and applied once per animation frame (no re-render per chunk); a `chat:state` first
// applies what is queued, so the order main sent stays the order the page sees.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { ChatApi, ChatChip, ChatState, PayloadOf, SettingsSection } from '../../shared/ipc.ts';
import type { MessageActions } from './MessageText.tsx';
import {
  canSend,
  canSendCi,
  disclosureDev,
  disclosureNeeded,
  emptyView,
  reduce,
  runningTurn,
  type ChatView,
  type ViewEvent,
} from './view.ts';

type Stream = PayloadOf<'chat:stream'>;

export interface ChatActions extends MessageActions {
  /** Subscribes to main and pulls the current state; returns the unsubscribe. */
  connect(): () => void;
  setDraft(text: string): void;
  /** Sends the draft (only when the chat can send, the disclosure is acknowledged and the draft is not blank). */
  send(): void;
  chip(chip: ChatChip): void;
  /** Stops the running turn (main ends its stream with `error{aborted}`). */
  abort(): void;
  /** Starts a new conversation (stopping a running request first). */
  newChat(): void;
  /** Acknowledges the disclosure shown (main re-plans a held request). */
  ackPrivacy(): void;
  undoFact(requestId: string, traceId: number, factId: number): void;
  /** Copies a stored reply, or its fenced code block `block`; resolves whether main copied it. */
  copy(messageId: number, block?: number): Promise<boolean>;
  /** Asks main to open a link (main's allow-list decides). */
  openLink(url: string): void;
  close(): void;
  /** Opens (or focuses) the settings window (`chat:open-settings`, M2-23), at `section` when given; the bubble stays. */
  openSettings(section?: SettingsSection): void;
  /**
   * The notice bubble is hovered / focused or released (M4-17): sent on every hover / focus event (main ignores a
   * repeat; the page keeps no copy, since a re-shown bubble starts released in main).
   */
  holdNotice(held: boolean): void;
  /** The notice card's measured height (DIP, M4-24): main clamps it and fits the window. */
  noticeSize(heightDip: number): void;
  /** «Передати» with the card's text as the user left it (main re-checks it; a refusal keeps the draft). */
  transferHandoff(draftId: string, title: string, body: string): void;
  /** «Скасувати» on a draft card. */
  cancelHandoff(draftId: string): void;
}

export interface ChatStoreDeps {
  readonly api: ChatApi;
  /** A fresh request id (a UUID). */
  readonly newId: () => string;
  /** Runs `flush` before the next paint (`requestAnimationFrame`). */
  readonly schedule: (flush: () => void) => void;
}

export interface Chat {
  readonly store: StoreApi<ChatView>;
  readonly actions: ChatActions;
}

export function createChat({ api, newId, schedule }: ChatStoreDeps): Chat {
  const store = createStore<ChatView>()(() => emptyView());
  const dispatch = (event: ViewEvent): void => {
    store.setState((view) => reduce(view, event), true);
  };
  let queue: Stream[] = [];
  let scheduled = false;
  const flush = (): void => {
    scheduled = false;
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    store.setState((view) => batch.reduce((v, payload) => reduce(v, { type: 'stream', payload }), view), true);
  };
  const onStream = (payload: Stream): void => {
    queue.push(payload);
    if (scheduled) return;
    scheduled = true;
    schedule(flush);
  };
  const onState = (state: ChatState): void => {
    flush();
    dispatch({ type: 'state', state });
  };
  const onNotice = (notice: PayloadOf<'chat:notice'>): void => {
    flush();
    dispatch({ type: 'dev-notice', notice });
  };
  const onHandoff = (event: PayloadOf<'chat:handoff'>): void => {
    flush();
    dispatch({ type: 'handoff', event });
  };

  const start = (requestId: string, call: Promise<Awaited<ReturnType<ChatApi['sendMessage']>>>): void => {
    call.then(
      (result) => {
        if (!result.ok) dispatch({ type: 'refused', requestId, reason: result.code });
        else if (!result.data.accepted) dispatch({ type: 'refused', requestId, reason: result.data.reason });
      },
      () => {
        dispatch({ type: 'refused', requestId, reason: 'internal' });
      },
    );
  };

  const actions: ChatActions = {
    connect() {
      const offState = api.onState(onState);
      const offStream = api.onStream(onStream);
      const offNotice = api.onNotice(onNotice);
      const offHandoff = api.onHandoff(onHandoff);
      // The pull only fills a page that no push reached yet (a push is never older than the pull).
      api.getState().then(
        (result) => {
          if (result.ok && store.getState().info === undefined) onState(result.data);
        },
        () => undefined,
      );
      return () => {
        offState();
        offStream();
        offNotice();
        offHandoff();
      };
    },
    setDraft(text) {
      dispatch({ type: 'draft', text });
    },
    send() {
      const view = store.getState();
      const text = view.draft;
      if (!canSend(view) || text.trim().length === 0) return;
      const requestId = newId();
      dispatch({ type: 'sent', requestId, prompt: { kind: 'text', text } });
      start(requestId, api.sendMessage(requestId, text));
    },
    chip(chip) {
      if (!(chip === 'explain-ci' ? canSendCi : canSend)(store.getState())) return;
      const requestId = newId();
      dispatch({ type: 'sent', requestId, prompt: { kind: 'chip', chip } });
      start(requestId, api.chip(requestId, chip));
    },
    abort() {
      const turn = runningTurn(store.getState());
      if (turn) api.abort(turn.requestId);
    },
    newChat() {
      flush();
      // The running request belongs to the conversation being left: stop it (its late messages are then stale).
      const turn = runningTurn(store.getState());
      if (turn) api.abort(turn.requestId);
      api.newChat();
      dispatch({ type: 'new-chat' });
    },
    ackPrivacy() {
      const view = store.getState();
      const destination = disclosureNeeded(view);
      if (destination !== undefined) api.ackPrivacy(destination, disclosureDev(view));
    },
    undoFact(requestId, traceId, factId) {
      dispatch({ type: 'undo', requestId, traceId, undo: 'pending' });
      api.undoFact(factId).then(
        (result) => {
          dispatch({ type: 'undo', requestId, traceId, undo: result.ok && result.data.undone ? 'undone' : 'failed' });
        },
        () => {
          dispatch({ type: 'undo', requestId, traceId, undo: 'failed' });
        },
      );
    },
    copy(messageId, block) {
      return api.copy(messageId, block).then(
        (result) => result.ok && result.data.copied,
        () => false,
      );
    },
    openLink(url) {
      api.openLink(url);
    },
    close() {
      api.close();
    },
    openSettings(section) {
      if (section === undefined) api.openSettings();
      else api.openSettings(section);
    },
    holdNotice(held) {
      api.noticeHold(held);
    },
    noticeSize(heightDip) {
      api.noticeSize(heightDip);
    },
    transferHandoff(draftId, title, body) {
      const card = store.getState().handoffs.find((c) => c.draftId === draftId);
      // One press at a time; a card that left the draft state has nothing to send.
      if (card?.state.kind !== 'draft' || card.state.transfer.kind === 'pending') return;
      dispatch({ type: 'handoff-transfer', draftId, result: { kind: 'pending' } });
      api.transferHandoff(draftId, title, body).then(
        (result) => {
          if (!result.ok) dispatch({ type: 'handoff-transfer', draftId, result: { kind: 'failed', code: 'failed' } });
          else if (result.data.ok) {
            dispatch({ type: 'handoff-transfer', draftId, result: { kind: 'ok', handoffId: result.data.handoffId } });
          } else dispatch({ type: 'handoff-transfer', draftId, result: { kind: 'failed', code: result.data.code } });
        },
        () => {
          dispatch({ type: 'handoff-transfer', draftId, result: { kind: 'failed', code: 'failed' } });
        },
      );
    },
    cancelHandoff(draftId) {
      const card = store.getState().handoffs.find((c) => c.draftId === draftId);
      if (card?.state.kind !== 'draft' || card.state.transfer.kind === 'pending') return;
      dispatch({ type: 'handoff-cancel', draftId });
      api.cancelHandoff(draftId);
    },
  };
  return { store, actions };
}
