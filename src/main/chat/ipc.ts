// The chat bubble's channels in main (plan M2-17; ADR 017). The router has already checked that the sender is the
// chat window's page and parsed the payload against `shared/ipc.ts`; the handlers act through `ChatIpcHandlers`, which
// the chat controller implements (`controller.ts`, M2-18; `chat:undo-fact` goes on to the tool host).
// Links go through `app:open-link` (`app/open-link-ipc.ts`, shared with settings).
// Rate limits: sends and chips share `CHAT_SEND_RATE` (an invoke past it answers `rate-limited`); copy, undo and the
// disclosure ack share `CHAT_ACTION_RATE` (the controller also writes the ack only when it changes), and so does
// `chat:open-settings` (M2-23: open or focus the settings window); abort, new chat, close and
// the state pull are not limited (each is idempotent, and a dropped abort or close would leave a turn running or the
// bubble open).
import { CHAT_ACTION_RATE, CHAT_SEND_RATE } from '../../content/ai.ts';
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
  ackPrivacy(destination: string): void;
  close(): void;
  getState(): ResponseOf<'chat:get-state'>;
  /** Opens (or focuses) the settings window, at `section` when given; the bubble stays as it is. */
  openSettings(section?: SettingsSection): void;
}

export function registerChatIpc(ipc: IpcRouter, handlers: ChatIpcHandlers, clock: () => number): void {
  const sends = { rate: rateOf(CHAT_SEND_RATE, clock) };
  const actions = { rate: rateOf(CHAT_ACTION_RATE, clock) };
  ipc.handle(CHANNEL.chatSend, (request) => handlers.send(request), sends);
  ipc.handle(CHANNEL.chatChip, (request) => handlers.chip(request), sends);
  ipc.on(CHANNEL.chatAbort, ({ requestId }) => {
    handlers.abort(requestId);
  });
  ipc.on(CHANNEL.chatNew, () => {
    handlers.newChat();
  });
  ipc.handle(CHANNEL.chatCopy, (request) => handlers.copy(request), actions);
  ipc.handle(CHANNEL.chatUndoFact, ({ factId }) => ({ undone: handlers.undoFact(factId) }), actions);
  ipc.on(
    CHANNEL.chatPrivacyAck,
    ({ destination }) => {
      handlers.ackPrivacy(destination);
    },
    actions,
  );
  ipc.on(CHANNEL.chatClose, () => {
    handlers.close();
  });
  ipc.handle(CHANNEL.chatGetState, () => handlers.getState());
  ipc.on(
    CHANNEL.chatOpenSettings,
    ({ section }) => {
      handlers.openSettings(section);
    },
    actions,
  );
}
