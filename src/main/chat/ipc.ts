// The chat bubble's channels in main (plan M2-17; ADR 017). The router has already checked that the sender is the
// chat window's page and parsed the payload against `shared/ipc.ts`; the handlers act through `ChatIpcHandlers`, which
// the chat controller implements (`controller.ts`, M2-18; `chat:undo-fact` goes on to the tool host).
// Links go through `app:open-link` (`app/open-link-ipc.ts`, shared with settings).
// Rate limits: sends and chips share `CHAT_SEND_RATE` (an invoke past it answers `rate-limited`); copy, undo and the
// disclosure ack share `CHAT_ACTION_RATE` (the controller also writes the ack only when it changes), and so does
// `chat:open-settings` (M2-23: open or focus the settings window); abort, new chat and close share the roomy
// `CHAT_CONTROL_RATE` (a person never reaches it, so no abort or close is lost), and the state pull has
// `IPC_READ_RATE` (M2-29 review: no channel without a gate). Handoff cards (M4-16): «Передати» and «Скасувати» share
// `CHAT_ACTION_RATE`. The notice bubble's hover / focus reports (M4-17) and its measured height (M4-24) have one own `CHAT_CONTROL_RATE`
// budget each.
import { CHAT_ACTION_RATE, CHAT_CONTROL_RATE, CHAT_SEND_RATE, IPC_READ_RATE } from '../../content/ai.ts';
import { CHANNEL, type RequestOf, type ResponseOf, type SettingsSection } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';

type Answer<T> = T | Promise<T>;

/** What main does for each chat message (`ChatController` implements it). */
export interface ChatIpcHandlers {
  send(request: RequestOf<'chat:send'>): Answer<ResponseOf<'chat:send'>>;
  chip(request: RequestOf<'chat:chip'>): Answer<ResponseOf<'chat:chip'>>;
  abort(requestId: string): void;
  newChat(): void;
  copy(request: RequestOf<'chat:copy'>): Answer<ResponseOf<'chat:copy'>>;
  undoFact(factId: number): boolean;
  ackPrivacy(destination: string, dev: boolean): void;
  close(): void;
  getState(): ResponseOf<'chat:get-state'>;
  /** Opens (or focuses) the settings window, at `section` when given; the bubble stays as it is. */
  openSettings(section?: SettingsSection): void;
  /** «Передати» on a draft card (`companion/handoffs.ts` `transfer`). */
  transferHandoff(request: RequestOf<'chat:handoff-transfer'>): ResponseOf<'chat:handoff-transfer'>;
  /** «Скасувати» on a draft card. */
  cancelHandoff(draftId: string): void;
  /** `chat:notice-hold` (M4-17): the notice bubble hovered / focused or released. */
  noticeHold(held: boolean): void;
  /** `chat:notice-size` (M4-24): the notice card's measured height; main clamps it and fits the window. */
  noticeSize(heightDip: number): void;
}

export function registerChatIpc(ipc: IpcRouter, handlers: ChatIpcHandlers, clock: () => number): void {
  const sends = { rate: rateOf(CHAT_SEND_RATE, clock) };
  const actions = { rate: rateOf(CHAT_ACTION_RATE, clock) };
  const controls = { rate: rateOf(CHAT_CONTROL_RATE, clock) };
  ipc.handle(CHANNEL.chatSend, (request) => handlers.send(request), sends);
  ipc.handle(CHANNEL.chatChip, (request) => handlers.chip(request), sends);
  ipc.on(
    CHANNEL.chatAbort,
    ({ requestId }) => {
      handlers.abort(requestId);
    },
    controls,
  );
  ipc.on(
    CHANNEL.chatNew,
    () => {
      handlers.newChat();
    },
    controls,
  );
  ipc.handle(CHANNEL.chatCopy, (request) => handlers.copy(request), actions);
  ipc.handle(CHANNEL.chatUndoFact, ({ factId }) => ({ undone: handlers.undoFact(factId) }), actions);
  ipc.on(
    CHANNEL.chatPrivacyAck,
    ({ destination, dev }) => {
      handlers.ackPrivacy(destination, dev);
    },
    actions,
  );
  ipc.on(
    CHANNEL.chatClose,
    () => {
      handlers.close();
    },
    controls,
  );
  ipc.handle(CHANNEL.chatGetState, () => handlers.getState(), { rate: rateOf(IPC_READ_RATE, clock) });
  ipc.handle(CHANNEL.chatHandoffTransfer, (request) => handlers.transferHandoff(request), actions);
  ipc.on(
    CHANNEL.chatHandoffCancel,
    ({ draftId }) => {
      handlers.cancelHandoff(draftId);
    },
    actions,
  );
  // Its own budget (same numbers as the controls): a page reporting hovers can never use up the close.
  ipc.on(
    CHANNEL.chatNoticeHold,
    ({ held }) => {
      handlers.noticeHold(held);
    },
    { rate: rateOf(CHAT_CONTROL_RATE, clock) },
  );
  // Its own budget too: the page measures on every content or font change, and a resize never uses up the hold.
  ipc.on(
    CHANNEL.chatNoticeSize,
    ({ heightDip }) => {
      handlers.noticeSize(heightDip);
    },
    { rate: rateOf(CHAT_CONTROL_RATE, clock) },
  );
  ipc.on(
    CHANNEL.chatOpenSettings,
    ({ section }) => {
      handlers.openSettings(section);
    },
    actions,
  );
}
