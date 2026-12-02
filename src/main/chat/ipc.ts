// The chat bubble's channels in main (plan M2-17; ADR 017). The router has already checked that the sender is the
// chat window's page and parsed the payload against `shared/ipc.ts`; the handlers act through `ChatIpcHandlers`.
// Until the chat controller (M2-18) supplies them, `chatIpcStubs` stands in — stated stubs, not behaviour (M2-18
// deletes `chatIpcStubs`):
//   - `chat:send` / `chat:chip` answer `{accepted: false, reason: 'disabled'}` (no worker turn yet);
//   - `chat:abort`, `chat:new`, `chat:privacy-ack`, `chat:close` do nothing; `chat:copy` copies nothing;
//   - `chat:get-state` throws, so the router answers `internal`: there is no state without the controller, and the
//     chat page is a placeholder that never asks;
//   - `chat:undo-fact` is real: the tool host undoes a fact `remember_fact` saved (M2-13).
// Links go through `app:open-link` (`app/open-link-ipc.ts`, shared with settings).
// Rate limits: sends and chips share `CHAT_SEND_RATE` (an invoke past it answers `rate-limited`); copy, undo and the
// disclosure ack share `CHAT_ACTION_RATE` (M2-18 also writes the ack only when it changes); abort, new chat, close and
// the state pull are not limited (each is idempotent, and a dropped abort or close would leave a turn running or the
// bubble open).
import { CHAT_ACTION_RATE, CHAT_SEND_RATE } from '../../content/ai.ts';
import { CHANNEL, type RequestOf, type ResponseOf } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';

type Answer<T> = T | Promise<T>;

/** What main does for each chat message (M2-18's controller implements it). */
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
}

/** The M2-17 stand-ins (see the header); `undoFact` is the tool host's. */
export function chatIpcStubs(undoFact: (factId: number) => boolean): ChatIpcHandlers {
  const refused = { accepted: false, reason: 'disabled' } as const;
  return {
    send: () => refused,
    chip: () => refused,
    abort: () => undefined,
    newChat: () => undefined,
    copy: () => ({ copied: false }),
    undoFact,
    ackPrivacy: () => undefined,
    close: () => undefined,
    getState: () => {
      throw new Error('chat:get-state has no chat controller until M2-18');
    },
  };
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
}
