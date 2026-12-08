// The chat bubble's view state (plan M2-21, ADR 017): a pure reducer over what main pushes (`chat:state`,
// `chat:stream`) and what the user did on the page (sent, refused, typed, «new chat», undo). It decides nothing main
// owns: main says whether a turn runs, what is stored and whether the chat is enabled; the page only shows it.
// - A turn is the page's own (`sent`, then main's `start`) or adopted: a `start` for a request id the page never sent
//   (the tray's «explain»). Any other message for an unknown or finished request is stale and ignored.
// - `delta`s are a preview; `done.say` (the stored reply) replaces it. An `error` end shows the character's line, if
//   any, and its code; the preview is dropped (nothing of it was stored). The typed text goes back into an empty draft
//   so the user can send it again (never resent by itself).
// - The finished turns stay on the page until a `chat:state` brings a different stored history (they are in it now,
//   or the conversation changed); a running turn always stays.
// - Dev notices (M4-17) are kept in arrival order, the newest `CHAT_NOTICE.logMax`; «new chat» clears them. The notice
//   bubble (`info.mode` `notice`) shows only the newest.
import { CHAT_NOTICE } from '../../content/chat.ts';
import type { ChatChip, ChatState, IpcErrorCode, PayloadOf } from '../../shared/ipc.ts';
import { CHAT_REFUSALS } from '../../shared/ipc.ts';

type Stream = PayloadOf<'chat:stream'>;
type TraceMessage = Extract<Stream, { kind: 'trace' }>;
type ErrorMessage = Extract<Stream, { kind: 'error' }>;

export type ChatRefusal = (typeof CHAT_REFUSALS)[number];

/** What the user asked (the page's own turns) or nothing known (`adopted`: main started it). */
export type Prompt =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'chip'; readonly chip: ChatChip }
  | { readonly kind: 'adopted' };

export type UndoState = 'none' | 'pending' | 'undone' | 'failed';

export interface TraceLine {
  readonly traceId: number;
  readonly tool: TraceMessage['tool'];
  readonly state: TraceMessage['state'];
  readonly ms: number | null;
  readonly factId: number | null;
  readonly undo: UndoState;
}

export type TurnStatus =
  /** Sent; main has not started it yet. */
  | { readonly kind: 'sending' }
  /** Started; nothing said yet (tools may run, or it waits for the disclosure ack). */
  | { readonly kind: 'thinking' }
  | { readonly kind: 'streaming' }
  /** `messageId` null: main could not store the reply (nothing to copy). */
  | { readonly kind: 'done'; readonly messageId: number | null }
  | { readonly kind: 'error'; readonly code: ErrorMessage['code']; readonly retryAfterS: number | null };

export interface Turn {
  readonly requestId: string;
  readonly prompt: Prompt;
  readonly status: TurnStatus;
  /** The streamed preview, then the final `say` (or the error line). */
  readonly text: string;
  readonly traces: readonly TraceLine[];
}

export type Notice = { readonly kind: 'refused'; readonly reason: ChatRefusal | IpcErrorCode };

/** A dev notice main sent (`chat:notice`). */
export type DevNotice = PayloadOf<'chat:notice'>;

export interface ChatView {
  /** The last `chat:state`; undefined until the first one arrives. */
  readonly info: ChatState | undefined;
  readonly turns: readonly Turn[];
  /** Dev notices, oldest first (M4-17). */
  readonly devNotices: readonly DevNotice[];
  readonly notice: Notice | undefined;
  /** The composer's text. */
  readonly draft: string;
}

export type ViewEvent =
  | { readonly type: 'state'; readonly state: ChatState }
  | { readonly type: 'stream'; readonly payload: Stream }
  | { readonly type: 'dev-notice'; readonly notice: DevNotice }
  | { readonly type: 'sent'; readonly requestId: string; readonly prompt: Exclude<Prompt, { kind: 'adopted' }> }
  | { readonly type: 'refused'; readonly requestId: string; readonly reason: ChatRefusal | IpcErrorCode }
  | { readonly type: 'draft'; readonly text: string }
  | { readonly type: 'new-chat' }
  | { readonly type: 'undo'; readonly requestId: string; readonly traceId: number; readonly undo: UndoState };

export const emptyView = (): ChatView => ({
  info: undefined,
  turns: [],
  devNotices: [],
  notice: undefined,
  draft: '',
});

/** The newest dev notice (the notice bubble's card). */
export const latestDevNotice = (view: ChatView): DevNotice | undefined => view.devNotices.at(-1);

const RUNNING: ReadonlySet<TurnStatus['kind']> = new Set(['sending', 'thinking', 'streaming']);

export const isRunning = (turn: Turn): boolean => RUNNING.has(turn.status.kind);

/** The turn in flight (main runs one at a time). */
export const runningTurn = (view: ChatView): Turn | undefined => view.turns.find(isRunning);

/** The chat is enabled, the disclosure is acknowledged and no turn runs. */
export const canSend = (view: ChatView): boolean =>
  view.info?.status.kind === 'enabled' &&
  view.info.status.disclosure.kind === 'none' &&
  runningTurn(view) === undefined;

/** The disclosure the next request needs (shown before any send, and while a started request waits for it). */
export const disclosureNeeded = (view: ChatView): string | undefined =>
  view.info?.status.kind === 'enabled' && view.info.status.disclosure.kind === 'needed'
    ? view.info.status.disclosure.destination
    : undefined;

/** The disclosure shown carries the dev line (a dev feature is on: `chat.disclosure.dev`). */
export const disclosureDev = (view: ChatView): boolean =>
  view.info?.status.kind === 'enabled' &&
  view.info.status.disclosure.kind === 'needed' &&
  view.info.status.disclosure.dev;

/** A started request is held by main until the user acknowledges the disclosure. */
export const heldForDisclosure = (view: ChatView): boolean =>
  disclosureNeeded(view) !== undefined && runningTurn(view)?.status.kind === 'thinking';

const sameHistory = (a: ChatState['history'], b: ChatState['history']): boolean =>
  a.length === b.length && a.every((row, i) => row.id === b[i]?.id);

const mapTurn = (view: ChatView, requestId: string, update: (turn: Turn) => Turn): ChatView => ({
  ...view,
  turns: view.turns.map((turn) => (turn.requestId === requestId ? update(turn) : turn)),
});

function upsertTrace(traces: readonly TraceLine[], message: TraceMessage): readonly TraceLine[] {
  const line: TraceLine = {
    traceId: message.traceId,
    tool: message.tool,
    state: message.state,
    ms: message.ms,
    factId: message.factId,
    undo: 'none',
  };
  const index = traces.findIndex((t) => t.traceId === message.traceId);
  return index < 0 ? [...traces, line] : traces.map((t, i) => (i === index ? line : t));
}

function onStream(view: ChatView, payload: Stream): ChatView {
  const turn = view.turns.find((t) => t.requestId === payload.requestId);
  if (turn === undefined) {
    if (payload.kind !== 'start') return view;
    const adopted: Turn = {
      requestId: payload.requestId,
      prompt: { kind: 'adopted' },
      status: { kind: 'thinking' },
      text: '',
      traces: [],
    };
    return { ...view, turns: [...view.turns, adopted] };
  }
  if (!isRunning(turn)) return view;
  return mapTurn(view, payload.requestId, (t): Turn => {
    switch (payload.kind) {
      case 'start':
        return t.status.kind === 'sending' ? { ...t, status: { kind: 'thinking' } } : t;
      case 'emotion':
        return t;
      case 'delta':
        return { ...t, status: { kind: 'streaming' }, text: t.text + payload.text };
      case 'trace':
        return {
          ...t,
          status: t.status.kind === 'sending' ? { kind: 'thinking' } : t.status,
          traces: upsertTrace(t.traces, payload),
        };
      case 'done':
        return { ...t, status: { kind: 'done', messageId: payload.messageId }, text: payload.say };
      case 'error':
        return {
          ...t,
          status: { kind: 'error', code: payload.code, retryAfterS: payload.retryAfterS },
          text: payload.say ?? '',
        };
    }
  });
}

/** After an error end, the turn's typed text refills an empty draft (only when this message ended the turn). */
function restoreDraft(before: ChatView, after: ChatView, requestId: string): ChatView {
  const was = before.turns.find((t) => t.requestId === requestId);
  if (was === undefined || !isRunning(was) || was.prompt.kind !== 'text' || after.draft.length > 0) return after;
  return { ...after, draft: was.prompt.text };
}

export function reduce(view: ChatView, event: ViewEvent): ChatView {
  switch (event.type) {
    case 'state': {
      const keep =
        view.info === undefined || sameHistory(view.info.history, event.state.history)
          ? view.turns
          : view.turns.filter(isRunning);
      return { ...view, info: event.state, turns: keep };
    }
    case 'stream': {
      const next = onStream(view, event.payload);
      return event.payload.kind === 'error' ? restoreDraft(view, next, event.payload.requestId) : next;
    }
    case 'sent': {
      const turn: Turn = {
        requestId: event.requestId,
        prompt: event.prompt,
        status: { kind: 'sending' },
        text: '',
        traces: [],
      };
      return {
        ...view,
        turns: [...view.turns, turn],
        notice: undefined,
        draft: event.prompt.kind === 'text' ? '' : view.draft,
      };
    }
    case 'refused': {
      const turn = view.turns.find((t) => t.requestId === event.requestId);
      if (turn?.status.kind !== 'sending') return view;
      return {
        ...view,
        turns: view.turns.filter((t) => t !== turn),
        notice: { kind: 'refused', reason: event.reason },
        draft: turn.prompt.kind === 'text' && view.draft.length === 0 ? turn.prompt.text : view.draft,
      };
    }
    case 'dev-notice':
      if (view.devNotices.some((n) => n.id === event.notice.id)) return view;
      return { ...view, devNotices: [...view.devNotices, event.notice].slice(-CHAT_NOTICE.logMax) };
    case 'draft':
      return { ...view, draft: event.text };
    case 'new-chat':
      return { ...view, turns: [], devNotices: [], notice: undefined };
    case 'undo':
      return mapTurn(view, event.requestId, (t) => ({
        ...t,
        traces: t.traces.map((line) => (line.traceId === event.traceId ? { ...line, undo: event.undo } : line)),
      }));
  }
}
