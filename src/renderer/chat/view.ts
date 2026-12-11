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
// - Dev notices (M4-17) are kept in arrival order, the newest `CHAT_NOTICE.logMax`; «new chat» clears them and the
//   handoff cards. The notice bubble (`info.mode` `notice`) shows only the newest.
// - Time order (M4-18): every page item (a turn, a notice, a handoff card) takes the next `seq` and `after` = the
//   newest stored message id the page knows (history or a finished turn). `timeline` places an item after the stored
//   rows with id ≤ `after`, items at one place by `seq`. A turn that ends stored (`done.messageId`) moves the items that
//   came after it past its rows, so a notice that arrived mid-turn stays below the turn once the turn is history.
// - Handoff cards (M4-18, `chat:handoff`, flat by state): a `draft` adds a card (a repeat keeps the user's edits), the
//   rest move it on by `draftId` or by `handoffId`; «Передати» marks it `pending` until main answers (a refusal keeps
//   the draft with the code), «Скасувати» ends it at once (main announces the same).
import { CHAT_NOTICE } from '../../content/chat.ts';
import type { ChatChip, ChatState, IpcErrorCode, PayloadOf } from '../../shared/ipc.ts';
import { CHAT_REFUSALS, HANDOFF_TRANSFER_CODES } from '../../shared/ipc.ts';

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

/** Where a page item sits in time (see the header): its arrival order and the newest stored id before it. */
export interface Placed {
  readonly seq: number;
  readonly after: number;
}

export interface Turn extends Placed {
  readonly requestId: string;
  readonly prompt: Prompt;
  readonly status: TurnStatus;
  /** The streamed preview, then the final `say` (or the error line). */
  readonly text: string;
  readonly traces: readonly TraceLine[];
}

export type Notice = { readonly kind: 'refused'; readonly reason: ChatRefusal | IpcErrorCode };

/** A dev notice main sent (`chat:notice`), placed in time. */
export type DevNotice = PayloadOf<'chat:notice'> & Placed;

export type HandoffTransferCode = (typeof HANDOFF_TRANSFER_CODES)[number];

/** «Передати» on a draft: not pressed, waiting for main, or refused (main's code, or `failed`: the call itself). */
export type TransferState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly code: HandoffTransferCode | 'failed' };

export type HandoffState =
  | { readonly kind: 'draft'; readonly transfer: TransferState }
  /** In Claude Code's queue (`ready`), taken by it, or withdrawn from the settings. */
  | { readonly kind: 'ready' | 'taken' | 'withdrawn'; readonly handoffId: number }
  | { readonly kind: 'expired' | 'cancelled' };

/** A handoff card: the draft main made (its text as drafted; the user's edits live in the card) and where it is now. */
export interface HandoffCard extends Placed {
  readonly draftId: string;
  readonly title: string;
  readonly body: string;
  readonly tainted: boolean;
  readonly state: HandoffState;
}

export type HandoffEvent = PayloadOf<'chat:handoff'>;

export interface ChatView {
  /** The last `chat:state`; undefined until the first one arrives. */
  readonly info: ChatState | undefined;
  readonly turns: readonly Turn[];
  /** Dev notices, oldest first (M4-17). */
  readonly devNotices: readonly DevNotice[];
  /** Handoff cards, oldest first (M4-18). */
  readonly handoffs: readonly HandoffCard[];
  /** The next page item's `seq`. */
  readonly seq: number;
  readonly notice: Notice | undefined;
  /** The composer's text. */
  readonly draft: string;
}

export type ViewEvent =
  | { readonly type: 'state'; readonly state: ChatState }
  | { readonly type: 'stream'; readonly payload: Stream }
  | { readonly type: 'dev-notice'; readonly notice: PayloadOf<'chat:notice'> }
  | { readonly type: 'handoff'; readonly event: HandoffEvent }
  | {
      readonly type: 'handoff-transfer';
      readonly draftId: string;
      readonly result:
        | { readonly kind: 'pending' }
        | { readonly kind: 'ok'; readonly handoffId: number }
        | { readonly kind: 'failed'; readonly code: HandoffTransferCode | 'failed' };
    }
  | { readonly type: 'handoff-cancel'; readonly draftId: string }
  | { readonly type: 'sent'; readonly requestId: string; readonly prompt: Exclude<Prompt, { kind: 'adopted' }> }
  | { readonly type: 'refused'; readonly requestId: string; readonly reason: ChatRefusal | IpcErrorCode }
  | { readonly type: 'draft'; readonly text: string }
  | { readonly type: 'new-chat' }
  | { readonly type: 'undo'; readonly requestId: string; readonly traceId: number; readonly undo: UndoState };

export const emptyView = (): ChatView => ({
  info: undefined,
  turns: [],
  devNotices: [],
  handoffs: [],
  seq: 0,
  notice: undefined,
  draft: '',
});

/** The newest stored message id the page knows: the history's, or a finished turn's reply. */
function lastStoredId(view: ChatView): number {
  let last = 0;
  for (const row of view.info?.history ?? []) last = Math.max(last, row.id);
  for (const turn of view.turns) if (turn.status.kind === 'done') last = Math.max(last, turn.status.messageId ?? 0);
  return last;
}

/** The place of the next page item; the caller stores `seq + 1` back. */
const placeNext = (view: ChatView): Placed => ({ seq: view.seq, after: lastStoredId(view) });

/** One row of the log, in time order (`timeline`). */
export type TimelineEntry =
  | { readonly kind: 'row'; readonly row: ChatState['history'][number] }
  | { readonly kind: 'turn'; readonly turn: Turn }
  | { readonly kind: 'notice'; readonly notice: DevNotice }
  | { readonly kind: 'handoff'; readonly card: HandoffCard };

/** The log's rows in time order: the stored history with the page's items placed among it (see the header). */
export function timeline(
  history: ChatState['history'],
  turns: readonly Turn[],
  notices: readonly DevNotice[],
  handoffs: readonly HandoffCard[],
): readonly TimelineEntry[] {
  const items: { readonly placed: Placed; readonly entry: TimelineEntry }[] = [
    ...turns.map((turn) => ({ placed: turn, entry: { kind: 'turn', turn } as const })),
    ...notices.map((notice) => ({ placed: notice, entry: { kind: 'notice', notice } as const })),
    ...handoffs.map((card) => ({ placed: card, entry: { kind: 'handoff', card } as const })),
  ];
  const at = (after: number): number => history.filter((row) => row.id <= after).length;
  const sorted = items
    .map((item) => ({ ...item, at: at(item.placed.after) }))
    .sort((a, b) => a.at - b.at || a.placed.seq - b.placed.seq);
  const out: TimelineEntry[] = [];
  let next = 0;
  /** Emits the items placed at or before `place` (after that many stored rows). */
  const emitUpTo = (place: number): void => {
    for (let item = sorted[next]; item !== undefined && item.at <= place; item = sorted[++next]) out.push(item.entry);
  };
  history.forEach((row, index) => {
    emitUpTo(index);
    out.push({ kind: 'row', row });
  });
  emitUpTo(Infinity);
  return out;
}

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

/**
 * The CI card's «Чому червоний?» (`explain-ci`) can be pressed: no turn runs, main's state has come, and no disclosure
 * waits. Unlike `canSend` a disabled chat allows it: main answers it with the CI template without a provider (M4-25
 * finding 6). A provider whose disclosure is not acknowledged yet blocks it like any other request: this turn may
 * send the CI log to that provider, so the ack comes first.
 */
export const canSendCi = (view: ChatView): boolean =>
  view.info !== undefined && disclosureNeeded(view) === undefined && runningTurn(view) === undefined;

/** Whether `chip` can be pressed now: the CI chip by `canSendCi`, every other chip by `canSend`. */
export const canSendChip = (view: ChatView, chip: ChatChip): boolean =>
  chip === 'explain-ci' ? canSendCi(view) : canSend(view);

/**
 * The CI chip will get a template answer, no AI: the chat is disabled (no provider, no key, unreadable keys), so the
 * card says so beside the chip. A budget spent today is only found once the turn is planned, so it is not shown here.
 */
export const ciChipTemplate = (view: ChatView): boolean => view.info?.status.kind === 'disabled';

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

/** A turn ending stored (`done.messageId`): the items that came while it ran go past its stored rows. */
function movePast(view: ChatView, turn: Turn, payload: Stream): ChatView {
  if (payload.kind !== 'done' || payload.messageId === null) return view;
  const stored = payload.messageId;
  const past = <T extends Placed>(item: T): T =>
    item.seq > turn.seq && item.after < stored ? { ...item, after: stored } : item;
  return { ...view, devNotices: view.devNotices.map(past), handoffs: view.handoffs.map(past) };
}

function onStream(view: ChatView, payload: Stream): ChatView {
  const turn = view.turns.find((t) => t.requestId === payload.requestId);
  if (turn === undefined) {
    if (payload.kind !== 'start') return view;
    const adopted: Turn = {
      ...placeNext(view),
      requestId: payload.requestId,
      prompt: { kind: 'adopted' },
      status: { kind: 'thinking' },
      text: '',
      traces: [],
    };
    return { ...view, turns: [...view.turns, adopted], seq: view.seq + 1 };
  }
  if (!isRunning(turn)) return view;
  return mapTurn(movePast(view, turn, payload), payload.requestId, (t): Turn => {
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

const mapDraft = (view: ChatView, draftId: string, update: (card: HandoffCard) => HandoffCard): ChatView => ({
  ...view,
  handoffs: view.handoffs.map((card) => (card.draftId === draftId ? update(card) : card)),
});

/** A queue row's card (by its `handoffId`) moves on: `ready` → `taken` / `withdrawn`. */
const mapQueued = (view: ChatView, handoffId: number, kind: 'taken' | 'withdrawn'): ChatView => ({
  ...view,
  handoffs: view.handoffs.map((card) =>
    card.state.kind === 'ready' && card.state.handoffId === handoffId ? { ...card, state: { kind, handoffId } } : card,
  ),
});

function onHandoff(view: ChatView, event: HandoffEvent): ChatView {
  switch (event.state) {
    case 'draft': {
      // A repeat (a reloaded page gets the live drafts again) keeps the card and the user's edits.
      if (view.handoffs.some((card) => card.draftId === event.draftId)) return view;
      const card: HandoffCard = {
        ...placeNext(view),
        draftId: event.draftId,
        title: event.title,
        body: event.body,
        tainted: event.tainted,
        state: { kind: 'draft', transfer: { kind: 'idle' } },
      };
      return { ...view, handoffs: [...view.handoffs, card], seq: view.seq + 1 };
    }
    case 'ready':
      return mapDraft(view, event.draftId, (card) =>
        card.state.kind === 'draft' ? { ...card, state: { kind: 'ready', handoffId: event.handoffId } } : card,
      );
    case 'cancelled':
    case 'expired': {
      const kind = event.state;
      return mapDraft(view, event.draftId, (card) =>
        card.state.kind === 'draft' ? { ...card, state: { kind } } : card,
      );
    }
    case 'taken':
    case 'withdrawn':
      return mapQueued(view, event.handoffId, event.state);
  }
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
        ...placeNext(view),
        requestId: event.requestId,
        prompt: event.prompt,
        status: { kind: 'sending' },
        text: '',
        traces: [],
      };
      return {
        ...view,
        turns: [...view.turns, turn],
        seq: view.seq + 1,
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
    case 'dev-notice': {
      if (view.devNotices.some((n) => n.id === event.notice.id)) return view;
      const notice: DevNotice = { ...event.notice, ...placeNext(view) };
      return { ...view, devNotices: [...view.devNotices, notice].slice(-CHAT_NOTICE.logMax), seq: view.seq + 1 };
    }
    case 'handoff':
      return onHandoff(view, event.event);
    case 'handoff-transfer': {
      const { result } = event;
      return mapDraft(view, event.draftId, (card) => {
        if (card.state.kind !== 'draft') return card;
        switch (result.kind) {
          case 'pending':
            return { ...card, state: { kind: 'draft', transfer: { kind: 'pending' } } };
          case 'ok':
            return { ...card, state: { kind: 'ready', handoffId: result.handoffId } };
          case 'failed':
            return { ...card, state: { kind: 'draft', transfer: { kind: 'failed', code: result.code } } };
        }
      });
    }
    case 'handoff-cancel':
      return mapDraft(view, event.draftId, (card) =>
        card.state.kind === 'draft' ? { ...card, state: { kind: 'cancelled' } } : card,
      );
    case 'draft':
      return { ...view, draft: event.text };
    case 'new-chat':
      return { ...view, turns: [], devNotices: [], handoffs: [], notice: undefined };
    case 'undo':
      return mapTurn(view, event.requestId, (t) => ({
        ...t,
        traces: t.traces.map((line) => (line.traceId === event.traceId ? { ...line, undo: event.undo } : line)),
      }));
  }
}
