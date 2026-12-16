// The chat bubble in main (ADR 017 §1, plan M2-18): it implements the chat channels (`ChatIpcHandlers`) and keeps the
// bubble window, the core's chat session and the turns (`turns.ts`) in step. It decides no behaviour: the core owns the
// body (`chat` / `turn` events in, `EndChat` out), main the window and the requests.
// - Open (hotkey `Ctrl+Shift+Space`, tray «Чат», radial «Поговорити», tray «Поясни скопійоване»): placed beside the
//   character's shown frame (`placement.ts`), the side it went to is the core's `chat{open, side}`; created lazily
//   (hidden until `ready-to-show`) and kept while open; `chat:state` is pushed on every open and on each page load.
// - Close (the bubble's close / Esc, Alt+F4, `EndChat`): the request is aborted, the window hidden and destroyed after
//   `CHAT_KEEP_HIDDEN_MS` (history lives in SQLite; reopening rebuilds the view). The window holds the AI worker
//   loaded while it exists (`hold('window')`), so the worker unloads only once it is gone (D-41).
// - `EndChat` is idempotent and order-free: a bubble already hidden or never shown stays so; an `EndChat` raised by the
//   open itself (hidden / switching) leaves it unshown.
// - The bubble follows the character: after every stage dispatch, once the body is back in the chat pose somewhere new
//   (a drag, a landing), the window moves and, if the side flipped, the core re-faces.
// - «Explain the copied text» from the tray opens the bubble and starts the chip once the page has loaded (the page
//   must exist to show the stream); the clipboard is read only then, inside the turn (D-39).
// - Handoff cards (M4-16): draft events (`companion/handoffs.ts`) and queue changes go to the page as `chat:handoff`;
//   a (re)loaded page gets the current conversation's live drafts again. «Передати» / «Скасувати» act on the drafts;
//   the chip `explain-ci` (the CI notice card's «Чому червоний?») starts the `explain-ci` request.
// - Dev notices (M4-17, `companion/notices.ts` builds them): with the bubble open, a `chat:notice` for its log; else the
//   same window in notice mode (`chat:state.mode`), fitted to the card (M4-24: the page reports its height,
//   `chat:notice-size`, clamped to `CHAT_NOTICE.minDip`..`noticeMaxDip`; a new window opens at that cap), shown with
//   `showInactive` (never focused, so typing elsewhere goes on) and hidden after the notice's read time
//   (`noticeShowMs`: `NOTICE_SHOW_MS` + per character, capped) unless the page reports it hovered /
//   focused (`chat:notice-hold`; the release restarts the wait), and in any case `NOTICE_HOLD_MAX_MS` after main's
//   last notice (M4-24: a page cannot hold it forever). Two timers at most. A notice window holds no AI worker.
//   An open (hotkey, tray, radial) turns a shown notice bubble into the chat.
import { CHAT_KEEP_HIDDEN_MS } from '../../content/ai.ts';
import { CHAT_NOTICE } from '../../content/chat.ts';
import {
  NOTICE_HOLD_MAX_MS,
  NOTICE_READ_MS_PER_CHAR,
  NOTICE_SHOW_MAX_MS,
  NOTICE_SHOW_MS,
  NOTICE_WELCOME_SHOW_MS,
} from '../../content/dev.ts';
import type { ChatSide, CharacterId } from '../../core/types.ts';
import type { Locale } from '../i18n.ts';
import type { DraftEvent, HandoffDraft, HandoffDrafts } from '../companion/handoffs.ts';
import {
  CHANNEL,
  type ChatHandoffEvent,
  type ChatNotice,
  type ChatState,
  type PayloadOf,
  type RequestOf,
  type ResponseOf,
  type SettingsSection,
} from '../../shared/ipc.ts';
import { isCharacterNameKey } from '../../i18n/keys.ts';
import { codeBlocks } from '../../shared/markdown.ts';
import { BUILTIN_PREFIX } from '../../shared/pack.ts';
import { sendEvent, type EventTargets, type RendererTarget } from '../ipc/handle.ts';
import type { Rect } from '../menu/placement.ts';
import type { ChatCoreEvent, DipBox } from '../stage/controller.ts';
import type { ChatIpcHandlers } from './ipc.ts';
import { bubblePlacement } from './placement.ts';
import type { ChatTurns } from './turns.ts';

/** What the controller asks of the turns. */
export type ChatTurnsPort = Pick<
  ChatTurns,
  'start' | 'abort' | 'newChat' | 'ackPrivacy' | 'status' | 'history' | 'replyText' | 'dispose' | 'currentConversation'
>;

/** A draft card as `chat:handoff` shows it. */
const draftCard = (draft: HandoffDraft): ChatHandoffEvent => ({
  state: 'draft',
  draftId: draft.draftId,
  title: draft.title,
  body: draft.body,
  tainted: draft.tainted,
});

/** `companion/handoffs.ts` `DraftEvent` → `chat:handoff`. */
export function handoffEventOf(event: DraftEvent): ChatHandoffEvent {
  switch (event.kind) {
    case 'draft':
      return draftCard(event.draft);
    case 'ready':
      return { state: 'ready', draftId: event.draftId, handoffId: event.handoffId };
    case 'cancelled':
    case 'expired':
      return { state: event.kind, draftId: event.draftId };
  }
}

/** What the window manager does for the bubble (`windows/manager.ts`). */
export interface ChatWindowPort {
  /** Creates the hidden bubble at `bounds` (none may exist); the hooks fire for this window only. */
  create(bounds: Rect, hooks: ChatWindowHooks): void;
  exists(): boolean;
  place(bounds: Rect): void;
  /** Shows, raises and focuses it. */
  show(): void;
  /** Shows and raises it without focus (the notice bubble, M4-17). */
  showInactive(): void;
  hide(): void;
  destroy(): void;
  contents(): RendererTarget | undefined;
}

export interface ChatWindowHooks {
  /** First paint is ready (`ready-to-show`). */
  readonly onReady: () => void;
  /** The page (re)loaded (`did-finish-load`): push `chat:state`. */
  readonly onLoad: () => void;
  /** Alt+F4 / the system close: hide instead (`close` is prevented while the app runs). */
  readonly onCloseRequest: () => void;
  /** Destroyed, for whatever reason (timer, crash, quit); once per window. */
  readonly onClosed: () => void;
}

export interface ChatStagePort {
  readonly active: CharacterId | undefined;
  /** The body is in the chat pose (not dragged / falling / landing). */
  readonly chatting: boolean;
  /** The character is hidden (M4-18: a notice bubble belongs to it and goes with it). */
  readonly hidden: boolean;
  /** The character's shown frame, screen DIP. */
  chatFrame(): DipBox | undefined;
  chatEvent(event: ChatCoreEvent): void;
}

export interface ChatControllerDeps {
  readonly window: ChatWindowPort;
  readonly stage: ChatStagePort;
  readonly workArea: () => Rect;
  /** `--compat-mode`: the window is opaque (no transparency), so the page draws the bubble without its tail. */
  readonly opaque: boolean;
  /** The requests (`turns.ts`), built with sinks that call this controller's `stream` / `stateChanged`. */
  readonly turns: ChatTurnsPort;
  /** The worker stays loaded while the bubble window exists. */
  readonly holdWorker: (held: boolean) => void;
  /** Removes a fact `remember_fact` saved this session (the tool host's undo). */
  readonly undoFact: (factId: number) => boolean;
  /** Writes the clipboard (`chat:copy`; Electron `clipboard.writeText`). */
  readonly writeClipboard: (text: string) => void;
  /** A fresh request id for main-initiated requests (the tray's «explain»). */
  readonly newId: () => string;
  /** `chat:open-settings` (M2-23): opens or focuses the settings window (`WindowManager.showSettings`). */
  readonly openSettings: (section?: SettingsSection) => void;
  /** The CI watcher holds a red run's failure (`chat:state.ciFailure`); absent = no watcher (never). */
  readonly ciFailure?: () => boolean;
  /** The interface language now (`LocaleService.current`, D-61): `chat:state.locale`, read at every push / pull. */
  readonly locale: () => Locale;
  /** The handoff drafts (M4-15); absent = no dev companion (a transfer answers `disabled`). */
  readonly drafts?: Pick<HandoffDrafts, 'transfer' | 'cancel' | 'list'>;
  readonly log: (line: string) => void;
}

/** The text a notice shows (its read time scales with it). */
function noticeText(notice: ChatNotice): string {
  switch (notice.kind) {
    case 'line':
      return notice.say;
    case 'ci-red':
      return [notice.say, notice.workflow, notice.job, notice.step].filter((part) => part !== null).join(' ');
    case 'quote':
      return notice.text;
    case 'notify':
      return notice.title;
    case 'handoff-taken':
      return [notice.say, notice.title].filter((part) => part !== null).join(' ');
    case 'welcome':
      return notice.say;
  }
}

/**
 * How long a notice stays unless held: a base, plus a reading pace per character, capped (M4-24). The first-run
 * welcome (MD-07) has its own longer time: besides its line the card carries the fixed hint rows, shown once per profile.
 */
export const noticeShowMs = (notice: ChatNotice): number =>
  notice.kind === 'welcome'
    ? NOTICE_WELCOME_SHOW_MS
    : Math.min(NOTICE_SHOW_MS + noticeText(notice).length * NOTICE_READ_MS_PER_CHAR, NOTICE_SHOW_MAX_MS);

/**
 * The notice window's height cap: `CHAT_NOTICE.maxDip` for dev notices (their text is line-clamped past it), the taller
 * `welcomeMaxDip` for the first-run welcome (MD-08: never clamped, the window holds the whole card).
 */
export const noticeMaxDip = (notice: ChatNotice): number =>
  notice.kind === 'welcome' ? CHAT_NOTICE.welcomeMaxDip : CHAT_NOTICE.maxDip;

/** The frame the bubble was placed for, in whole DIPs: a sub-pixel change of the shown frame does not move it. */
const frameKey = (frame: DipBox): string =>
  [frame.x, frame.y, frame.width, frame.height].map((n) => Math.round(n)).join(',');

export class ChatController implements ChatIpcHandlers {
  readonly #deps: ChatControllerDeps;
  /** The chat session is open (the bubble shown or about to be). */
  #open = false;
  #side: ChatSide = 'right';
  #loaded = false;
  /** The frame the bubble was last placed for (a new rest spot moves it). */
  #placedFor: string | undefined;
  #destroyTimer: ReturnType<typeof setTimeout> | undefined;
  /** The tray's «explain» waits for the page to load. */
  #pendingExplain = false;
  #disposed = false;
  #turnsRequested = 0;
  /** The window is shown in notice mode (never while the chat is open). */
  #notice = false;
  /** The page reports the notice bubble hovered / focused: no auto-hide. */
  #noticeHeld = false;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The shown notice's height cap (`noticeMaxDip`). */
  #noticeMax: number = CHAT_NOTICE.maxDip;
  /** The notice window's height: the cap until the page measures its card (`chat:notice-size`), then that, clamped. */
  #noticeHeight: number = CHAT_NOTICE.maxDip;
  /** The newest notice's read time (`noticeShowMs`). */
  #noticeShowMs = NOTICE_SHOW_MS;
  /** Closes the notice bubble `NOTICE_HOLD_MAX_MS` after main's last notice, whatever the page says. */
  #noticeCapTimer: ReturnType<typeof setTimeout> | undefined;
  /** Notices for a page that has not loaded yet (sent on load, in order). */
  #pendingNotices: { readonly id: string; readonly notice: ChatNotice }[] = [];
  /** The worker is held for this window (the chat opened in it; a notice window holds none). */
  #holding = false;

  constructor(deps: ChatControllerDeps) {
    this.#deps = deps;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /** Turns asked for so far (send, chip, tray «explain»), accepted or not: user activity for `--perf-ai-unload`. */
  get turnsRequested(): number {
    return this.#turnsRequested;
  }

  // --- opening and closing ---

  /** Opens (or raises) the bubble beside the character. */
  open(): void {
    if (this.#disposed) return;
    const { stage, window } = this.#deps;
    if (this.#nameKey(stage.active) === undefined) {
      this.#deps.log('[chat] no built-in character on stage: the chat stays closed');
      return;
    }
    const frame = stage.chatFrame();
    if (frame === undefined) return;
    const { bounds, side } = bubblePlacement(frame, this.#deps.workArea());
    this.#clearDestroy();
    this.#open = true;
    this.#side = side;
    this.#placedFor = frameKey(frame);
    stage.chatEvent({ type: 'chat', op: 'open', side });
    // The core refused it (hidden, switching): its `EndChat` already closed the session (read through the getter: the
    // dispatch above may have changed it).
    if (!this.isOpen) return;
    // A notice bubble shown now becomes the chat (same window, full size, focused).
    this.#endNotice();
    if (window.exists()) {
      window.place(bounds);
      window.show();
      this.#pushState();
    } else {
      this.#create(bounds);
    }
    if (!this.#holding) {
      this.#holding = true;
      this.#deps.holdWorker(true);
    }
  }

  /**
   * A dev notice (M4-17): into the open bubble's log, or the bubble shown without focus in notice mode. Nothing
   * without a built-in character on stage or a frame to place it by; nothing after `dispose`.
   */
  showNotice(id: string, notice: ChatNotice): void {
    if (this.#disposed) return;
    if (this.#open) {
      this.#sendNotice(id, notice);
      return;
    }
    const { stage, window } = this.#deps;
    if (this.#nameKey(stage.active) === undefined || stage.hidden) return;
    const frame = stage.chatFrame();
    if (frame === undefined) return;
    // A new window's page has measured nothing yet: it opens at the cap until it does. A shown window keeps its fitted
    // height within the new notice's cap until the page measures the new card.
    this.#noticeMax = noticeMaxDip(notice);
    this.#noticeHeight = window.exists() ? Math.min(this.#noticeHeight, this.#noticeMax) : this.#noticeMax;
    const { bounds, side } = bubblePlacement(frame, this.#deps.workArea(), this.#noticeHeight);
    this.#clearDestroy();
    const wasShown = this.#notice;
    this.#noticeShowMs = noticeShowMs(notice);
    this.#notice = true;
    this.#side = side;
    this.#placedFor = frameKey(frame);
    if (window.exists()) {
      window.place(bounds);
      if (!wasShown) {
        // A fresh notice bubble starts released (the page reports a hover again).
        this.#noticeHeld = false;
        window.showInactive();
      }
      this.#pushState();
    } else {
      this.#noticeHeld = false;
      this.#create(bounds);
    }
    this.#sendNotice(id, notice);
    this.#armNotice();
    this.#armNoticeCap();
  }

  /** `chat:notice-hold`: the notice bubble hovered / focused or released (ignored unless one is shown). */
  noticeHold(held: boolean): void {
    if (this.#disposed || !this.#notice || held === this.#noticeHeld) return;
    this.#noticeHeld = held;
    this.#armNotice();
  }

  /**
   * `chat:notice-size` (M4-24): the page measured its card. Clamped to `CHAT_NOTICE.minDip`..the notice's cap, the window is
   * re-placed at that height (its bottom stays level with the feet). Ignored unless a notice bubble is shown.
   */
  noticeSize(heightDip: number): void {
    if (this.#disposed || !this.#notice) return;
    const height = Math.min(Math.max(Math.round(heightDip), CHAT_NOTICE.minDip), this.#noticeMax);
    if (height === this.#noticeHeight) return;
    this.#noticeHeight = height;
    const { stage, window } = this.#deps;
    const frame = stage.chatFrame();
    if (frame === undefined || !window.exists()) return;
    this.#placedFor = frameKey(frame);
    const { bounds, side } = bubblePlacement(frame, this.#deps.workArea(), height);
    window.place(bounds);
    if (side !== this.#side) {
      this.#side = side;
      this.#pushState();
    }
  }

  /** Tray «Поясни скопійоване»: open, then the explain chip (once the page can show it). */
  explainClipboard(): void {
    this.#turnsRequested++;
    this.open();
    if (!this.#open) return;
    if (this.#loaded) this.#startExplain();
    else this.#pendingExplain = true;
  }

  /** The bubble's close / Esc (`chat:close`) and Alt+F4: abort, end the session, hide. Nothing after `dispose`. */
  openSettings(section?: SettingsSection): void {
    if (this.#disposed) return;
    this.#deps.openSettings(section);
  }

  close(): void {
    if (this.#disposed) return;
    if (this.#notice) {
      this.#hideNotice();
      return;
    }
    const wasOpen = this.#open;
    this.#endSession();
    if (wasOpen) this.#deps.stage.chatEvent({ type: 'chat', op: 'close' });
  }

  /** `EndChat` from the core (hidden / switch / away; the reason changes nothing here): the session is already over there. Idempotent. */
  endChat(): void {
    this.#endSession();
  }

  /**
   * After every stage dispatch: move the bubble to a new rest spot, re-facing the body if the side flipped. A notice
   * bubble (M4-18) goes when the character hides and otherwise follows its frame (no chat pose to wait for).
   */
  sync(): void {
    const { stage, window } = this.#deps;
    if (this.#notice) {
      this.#syncNotice();
      return;
    }
    if (!this.#open || !window.exists() || !stage.chatting) return;
    const frame = stage.chatFrame();
    if (frame === undefined) return;
    const key = frameKey(frame);
    if (key === this.#placedFor) return;
    this.#placedFor = key;
    const { bounds, side } = bubblePlacement(frame, this.#deps.workArea());
    window.place(bounds);
    if (side !== this.#side) {
      this.#side = side;
      stage.chatEvent({ type: 'chat', op: 'open', side });
      this.#pushState();
    }
  }

  #syncNotice(): void {
    const { stage, window } = this.#deps;
    if (stage.hidden) {
      this.#hideNotice();
      return;
    }
    if (!window.exists()) return;
    const frame = stage.chatFrame();
    if (frame === undefined) return;
    const key = frameKey(frame);
    if (key === this.#placedFor) return;
    this.#placedFor = key;
    const { bounds, side } = bubblePlacement(frame, this.#deps.workArea(), this.#noticeHeight);
    window.place(bounds);
    if (side !== this.#side) {
      this.#side = side;
      this.#pushState();
    }
  }

  /** At quit: timers cleared; the window goes with `WindowManager.destroyAll`. */
  dispose(): void {
    this.#disposed = true;
    this.#clearDestroy();
    this.#clearNoticeTimers();
    this.#pendingNotices = [];
    this.#deps.turns.dispose();
  }

  // --- ChatIpcHandlers ---

  send(request: RequestOf<'chat:send'>): ResponseOf<'chat:send'> {
    this.#turnsRequested++;
    if (!this.#open) return { accepted: false, reason: 'disabled' };
    return this.#deps.turns.start(request.requestId, { kind: 'message', text: request.text });
  }

  chip({ requestId, chip }: RequestOf<'chat:chip'>): ResponseOf<'chat:chip'> {
    this.#turnsRequested++;
    if (!this.#open) return { accepted: false, reason: 'disabled' };
    return this.#deps.turns.start(requestId, chip === 'explain-ci' ? { kind: 'explain-ci' } : { kind: 'chip', chip });
  }

  transferHandoff({ draftId, title, body }: RequestOf<'chat:handoff-transfer'>): ResponseOf<'chat:handoff-transfer'> {
    const drafts = this.#deps.drafts;
    return drafts === undefined ? { ok: false, code: 'disabled' } : drafts.transfer(draftId, { title, body });
  }

  cancelHandoff(draftId: string): void {
    this.#deps.drafts?.cancel(draftId);
  }

  /** A `chat:handoff` for a loaded page (dropped when there is none: a reload gets the live drafts again). */
  handoff(event: ChatHandoffEvent): void {
    if (this.#loaded) sendEvent(this.#targets, 'chat', CHANNEL.chatHandoff, event);
  }

  abort(requestId: string): void {
    this.#deps.turns.abort(requestId);
  }

  newChat(): void {
    this.#deps.turns.newChat();
  }

  /**
   * `chat:copy`: only while the bubble is open, from the stored row: the whole reply in full (not the bubble's cut
   * view); a code block by its number in the bubble's view, since `codeBlocks` parses the same `cutText(…, SAY_MAX)`
   * prefix the page does (`MD_INPUT_MAX`), so a block past the cut is not there for either.
   */
  copy({ messageId, block }: RequestOf<'chat:copy'>): ResponseOf<'chat:copy'> {
    if (!this.#open) return { copied: false };
    const reply = this.#deps.turns.replyText(messageId);
    if (reply === undefined) return { copied: false };
    const text = block === undefined ? reply : codeBlocks(reply)[block];
    if (text === undefined || text.length === 0) return { copied: false };
    this.#deps.writeClipboard(text);
    return { copied: true };
  }

  undoFact(factId: number): boolean {
    return this.#deps.undoFact(factId);
  }

  ackPrivacy(destination: string, dev: boolean): void {
    this.#deps.turns.ackPrivacy(destination, dev);
  }

  /**
   * Throws with no built-in character on stage: the router answers the invoke with its generic error, and the bubble
   * cannot be open then anyway (`open` refuses).
   */
  getState(): ChatState {
    const state = this.#state();
    if (state === undefined) throw new Error('chat:get-state without a built-in character on stage');
    return state;
  }

  /** The CI watcher's held failure may have changed (`GitCi` `onChange`): push `chat:state` to a loaded page. */
  ciChanged(): void {
    this.#pushState();
  }

  /** The turns' state changed (status, disclosure, history): push it to a loaded page. */
  stateChanged(): void {
    this.#pushState();
  }

  /** A `chat:stream` payload for the page (dropped when there is none). */
  stream(payload: PayloadOf<'chat:stream'>): void {
    sendEvent(this.#targets, 'chat', CHANNEL.chatStream, payload);
  }

  // --- internals ---

  /** Creates the window (hidden until its first paint) for the chat or a notice, whichever is wanted when it is ready. */
  #create(bounds: Rect): void {
    const { window } = this.#deps;
    this.#loaded = false;
    window.create(bounds, {
      onReady: () => {
        if (this.#open) window.show();
        else if (this.#notice) window.showInactive();
      },
      onLoad: () => {
        this.#loaded = true;
        this.#pushState();
        this.#pushDrafts();
        const pending = this.#pendingNotices;
        this.#pendingNotices = [];
        for (const { id, notice } of pending) this.#sendNotice(id, notice);
        if (this.#pendingExplain) {
          this.#pendingExplain = false;
          this.#startExplain();
        }
      },
      onCloseRequest: () => {
        this.close();
      },
      onClosed: () => {
        this.#onWindowClosed();
      },
    });
  }

  /** To a loaded page now, else once it loads (at most `CHAT_NOTICE.logMax` wait). */
  #sendNotice(id: string, notice: ChatNotice): void {
    if (this.#loaded) {
      sendEvent(this.#targets, 'chat', CHANNEL.chatNotice, { id, notice });
      return;
    }
    this.#pendingNotices = [...this.#pendingNotices, { id, notice }].slice(-CHAT_NOTICE.logMax);
  }

  /** The one auto-hide timer: (re)armed for the newest notice's read time while a notice bubble is shown and not held. */
  #armNotice(): void {
    this.#clearNoticeTimer();
    if (!this.#notice || this.#noticeHeld) return;
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = undefined;
      this.#hideNotice();
    }, this.#noticeShowMs);
  }

  /** The hold cap: (re)armed by main's notices only, never by the page's hold reports. */
  #armNoticeCap(): void {
    if (this.#noticeCapTimer !== undefined) clearTimeout(this.#noticeCapTimer);
    this.#noticeCapTimer = setTimeout(() => {
      this.#noticeCapTimer = undefined;
      this.#hideNotice();
    }, NOTICE_HOLD_MAX_MS);
  }

  #clearNoticeTimer(): void {
    if (this.#noticeTimer !== undefined) clearTimeout(this.#noticeTimer);
    this.#noticeTimer = undefined;
  }

  /** Both notice timers (the notice bubble ends, or quit). */
  #clearNoticeTimers(): void {
    this.#clearNoticeTimer();
    if (this.#noticeCapTimer !== undefined) clearTimeout(this.#noticeCapTimer);
    this.#noticeCapTimer = undefined;
  }

  /** Leaves notice mode without touching the window (the chat takes it over). */
  #endNotice(): void {
    this.#notice = false;
    this.#noticeHeld = false;
    this.#clearNoticeTimers();
  }

  /** The notice bubble goes: hidden, then destroyed like a closed chat (`CHAT_KEEP_HIDDEN_MS`). */
  #hideNotice(): void {
    if (!this.#notice) return;
    this.#endNotice();
    this.#pendingNotices = [];
    if (!this.#deps.window.exists()) return;
    this.#deps.window.hide();
    this.#armDestroy();
  }

  #armDestroy(): void {
    this.#clearDestroy();
    this.#destroyTimer = setTimeout(() => {
      this.#destroyTimer = undefined;
      if (!this.#open && !this.#notice) this.#deps.window.destroy();
    }, CHAT_KEEP_HIDDEN_MS);
  }

  readonly #targets: EventTargets = (role) => (role === 'chat' ? this.#deps.window.contents() : undefined);

  #startExplain(): void {
    const ack = this.#deps.turns.start(this.#deps.newId(), { kind: 'chip', chip: 'explain-clipboard' });
    if (!ack.accepted) this.#deps.log(`[chat] explain not started: ${ack.reason}`);
  }

  #endSession(): void {
    this.#pendingExplain = false;
    this.#deps.turns.abort();
    // Already closed (or never opened): the window is hidden and its destroy timer runs; nothing more to do.
    if (!this.#open) return;
    this.#open = false;
    if (!this.#deps.window.exists()) return;
    this.#deps.window.hide();
    this.#armDestroy();
  }

  #onWindowClosed(): void {
    // At quit `WindowManager.destroyAll` runs after `dispose`: the stage, the turns and the worker are going too.
    if (this.#disposed) return;
    this.#clearDestroy();
    this.#loaded = false;
    this.#pendingNotices = [];
    if (this.#notice) this.#endNotice();
    if (this.#holding) {
      this.#holding = false;
      this.#deps.holdWorker(false);
    }
    // A window that died while open (a crashed page): the session ends with it.
    if (this.#open) this.close();
  }

  #clearDestroy(): void {
    if (this.#destroyTimer !== undefined) clearTimeout(this.#destroyTimer);
    this.#destroyTimer = undefined;
  }

  #nameKey(id: CharacterId | undefined): ChatState['nameKey'] | undefined {
    if (id === undefined || !id.startsWith(BUILTIN_PREFIX)) return undefined;
    const key = `character.${id.slice(BUILTIN_PREFIX.length)}.name`;
    return isCharacterNameKey(key) ? key : undefined;
  }

  #state(): ChatState | undefined {
    const active = this.#deps.stage.active;
    const nameKey = this.#nameKey(active);
    if (active === undefined || nameKey === undefined) return undefined;
    return {
      status: this.#deps.turns.status(),
      characterKey: active,
      nameKey,
      side: this.#side,
      opaque: this.#deps.opaque,
      mode: this.#notice ? 'notice' : 'chat',
      ciFailure: this.#deps.ciFailure?.() ?? false,
      history: this.#deps.turns.history(),
      locale: this.#deps.locale(),
    };
  }

  /** The current conversation's live draft cards (a page that loaded after they were drafted). */
  #pushDrafts(): void {
    const conversation = this.#deps.turns.currentConversation();
    if (conversation === undefined || this.#deps.drafts === undefined) return;
    for (const draft of this.#deps.drafts.list(conversation)) this.handoff(draftCard(draft));
  }

  #pushState(): void {
    if (!this.#loaded) return;
    const state = this.#state();
    if (state !== undefined) sendEvent(this.#targets, 'chat', CHANNEL.chatState, state);
  }
}
