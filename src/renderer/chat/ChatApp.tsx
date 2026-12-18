// The chat bubble page (ADR 017 §1, UI-GUIDE §3, plan M2-21). It draws the store (`store.ts`: `chat:state` +
// `chat:stream`) and calls the typed preload API through the store's actions; main decides everything else (whether a
// turn runs, what is stored, the disclosure, the copy text). Keyboard: Enter sends, Shift+Enter adds a line, Esc closes
// (the page owns Esc once loaded: `chat:close`). The message list is a `log` (polite live region) that is `aria-busy`
// while a turn runs, so a screen reader reads the final reply once, not every streamed chunk. M2-29 review: the log is
// the only live region for what is in it (an end line, a copy result): no live region nests inside it, so nothing is
// announced twice. Focus: the input on show, the disclosure's ack while it is needed (nothing can be sent before it),
// the disabled card's «Settings» while chat is off, and back there whenever the focused control went away or turned
// disabled (Stop, the ack, Undo). Chips and Send are busy buttons (UI-GUIDE §4, M2-32 O-7): `aria-disabled` and a
// guarded handler, never `disabled`, so a chip pressed by keyboard keeps its focus while the turn runs.
// Dev notices (M4-17, M4-18): in the open bubble a card in the log, in time order with the turns (`timeline`), named by
// its source (CI, Claude Code, the character); the newest CI card carries «Чому червоний?» (`explain-ci`, a busy chip
// like the row's). Handoff cards (M4-18, M4-24): the draft's title and body are editable plain text (an input and a
// textarea, never Markdown), a tainted draft wears its badge on the title row and a hint the group is described by;
// Ctrl+Enter in a field hands it off, the first Esc in an edited card only leaves the field; «Передати» / «Скасувати»
// stay in view at the log's bottom (sticky), then a state line. A draft that came out of view and was never seen gets a
// «Нова чернетка» chip over the log's bottom that scrolls to it. Nothing takes focus when a card comes (the log announces
// it); a pressed button that goes away hands focus home like Stop does. In notice mode (`info.mode`, main showed the
// window without focus) the newest card alone under the header (`NoticeView`: fitted to the card, line-clamped past the
// cap), plain text (an agent's words are a quote tagged «Claude Code», never Markdown), and every hover / focus change
// reported to main (`holdNotice`), which keeps the bubble while it is held. Nothing takes focus in notice mode.
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useStore } from 'zustand';
import { USER_MESSAGE_MAX } from '../../content/ai.ts';
import { HANDOFF_BODY_MAX, HANDOFF_TITLE_MAX } from '../../content/dev.ts';
import { CHAT_NOTICE } from '../../content/chat.ts';
import { ciFactsText } from '../../i18n/ci-facts.ts';
import { isMessageKey, LOCALES, type Locale, type MessageKey, type Translate } from '../../i18n/translator.ts';
import { useDocumentLang, type Translators } from '../shared/locale.ts';
import type { ChatChip, ChatNotice, ChatState, PayloadOf } from '../../shared/ipc.ts';
import { BUBBLE_CHIPS } from '../../shared/ipc.ts';
import { BUILTIN_PREFIX } from '../../shared/pack.ts';
import { cx } from '../shared/cx.ts';
import { Icon } from '../shared/icons.tsx';
import shared from '../shared/shared.module.css';
import { withSlots } from '../shared/slots.tsx';
import styles from './Chat.module.css';
import { Countdown } from './Countdown.tsx';
import { CopyButton } from './CopyButton.tsx';
import { MessageText, PlainText } from './MessageText.tsx';
import type { Chat, ChatActions } from './store.ts';
import {
  canSend,
  canSendCi,
  ciChipTemplate,
  disclosureDev,
  disclosureNeeded,
  heldForDisclosure,
  isRunning,
  latestDevNotice,
  runningTurn,
  timeline,
  type DevNotice,
  type HandoffCard,
  type HandoffState,
  type HandoffTransferCode,
  type Notice,
  type TraceLine,
  type Turn,
  type TurnStatus,
} from './view.ts';

type EndCode = Extract<TurnStatus, { kind: 'error' }>['code'];
type DisabledReason = Extract<ChatState['status'], { kind: 'disabled' }>['reason'];

const CHIP_LABEL: Record<ChatChip, MessageKey> = {
  slow: 'chat.chip.slow',
  disk: 'chat.chip.disk',
  'explain-clipboard': 'chat.chip.explain',
  'explain-ci': 'chat.chip.explainCi',
};

const END_LABEL: Record<EndCode, MessageKey> = {
  provider: 'chat.end.provider',
  auth: 'chat.end.auth',
  'local-down': 'chat.end.local-down',
  offline: 'chat.end.offline',
  timeout: 'chat.end.timeout',
  busy: 'chat.end.busy',
  'model-unavailable': 'chat.end.model-unavailable',
  aborted: 'chat.end.aborted',
  'no-provider': 'chat.end.no-provider',
  'no-secrets': 'chat.end.no-secrets',
  'empty-clipboard': 'chat.end.empty-clipboard',
  budget: 'chat.end.budget',
};

/** Whether an end shows its code as a small detail: only where a code helps a bug report, not a self-explaining end. */
const END_DETAIL: Record<EndCode, boolean> = {
  provider: true,
  auth: true,
  'local-down': true,
  offline: true,
  timeout: true,
  busy: true,
  'model-unavailable': true,
  aborted: false,
  'no-provider': false,
  'no-secrets': false,
  'empty-clipboard': false,
  budget: false,
};

/**
 * The ends a settings change fixes (M2-21 review → M2-23): they get a «Settings» button. The others are transient
 * (retry later), the user's own (aborted, an empty clipboard) or need a network.
 */
const END_SETTINGS: Record<EndCode, boolean> = {
  provider: false,
  auth: true,
  'local-down': false,
  offline: false,
  timeout: false,
  busy: false,
  'model-unavailable': true,
  aborted: false,
  'no-provider': true,
  'no-secrets': true,
  'empty-clipboard': false,
  budget: true,
};

/** A readable name per tool a turn may offer (the dev tools too, M4-16); the raw id stays in the tooltip. */
const TOOL_LABEL: Record<TraceLine['tool'], MessageKey> = {
  get_system_summary: 'chat.tool.get_system_summary',
  get_top_processes: 'chat.tool.get_top_processes',
  get_disk_usage: 'chat.tool.get_disk_usage',
  get_network_status: 'chat.tool.get_network_status',
  remember_fact: 'chat.tool.remember_fact',
  get_dev_status: 'chat.tool.get_dev_status',
  get_ci_failure: 'chat.tool.get_ci_failure',
  draft_handoff: 'chat.tool.draft_handoff',
};

/** The dev data the disclosure lists when a dev feature is on (`chat.disclosure.dev`, one item each, M4-24). */
const DISCLOSURE_DEV_ITEMS: readonly MessageKey[] = [
  'chat.disclosure.dev.ciLog',
  'chat.disclosure.dev.ciNames',
  'chat.disclosure.dev.branch',
  'chat.disclosure.dev.changes',
  'chat.disclosure.dev.lastEvent',
];

const DISABLED_LABEL: Record<DisabledReason, MessageKey> = {
  'no-provider': 'chat.disabled.no-provider',
  'no-key': 'chat.disabled.no-key',
  'no-secrets': 'chat.disabled.no-secrets',
};

/** The character's own line for a disabled reason (no `noKey` moment yet: persona-designer follow-up). */
const DISABLED_MOMENT: Record<DisabledReason, string | undefined> = {
  'no-provider': 'noProvider',
  'no-key': undefined,
  'no-secrets': 'noSecrets',
};

const TRACE_LABEL: Record<Exclude<TraceLine['state'], 'ok'>, MessageKey> = {
  running: 'chat.trace.running',
  denied: 'chat.trace.denied',
  unavailable: 'chat.trace.unavailable',
  duplicate: 'chat.trace.duplicate',
  secret: 'chat.trace.secret',
  full: 'chat.trace.full',
  'not-stored': 'chat.trace.not-stored',
};

const UNDO_LABEL: Record<Exclude<TraceLine['undo'], 'none'>, MessageKey> = {
  pending: 'chat.trace.undoing',
  undone: 'chat.trace.undone',
  failed: 'chat.trace.undoFailed',
};

const noticeKey = (notice: Notice): MessageKey => {
  switch (notice.reason) {
    case 'turn-running':
    case 'disabled':
    case 'rate-limited':
      return `chat.refused.${notice.reason}`;
    default:
      return 'chat.refused.failed';
  }
};

/** The character's line `line.<id>.<moment>`, when the locales carry it (built-ins only). */
function characterLine(t: Translate, characterKey: string, moment: string | undefined): string | undefined {
  if (moment === undefined || !characterKey.startsWith(BUILTIN_PREFIX)) return undefined;
  const key = `line.${characterKey.slice(BUILTIN_PREFIX.length)}.${moment}`;
  return isMessageKey(key) ? t(key) : undefined;
}

const NOTIFY_LABEL: Record<Extract<ChatNotice, { kind: 'notify' }>['level'], MessageKey> = {
  info: 'chat.notice.notify.info',
  warn: 'chat.notice.notify.warn',
  error: 'chat.notice.notify.error',
};

/** The source tag of a notice (mono): «Claude Code» for the agent's own words, «CI» for the watcher's facts. */
function SourceTag({ children }: { children: string }) {
  return <span className={styles.devNoticeSource}>{children}</span>;
}

/** Who a notice is from, for its group's name: the CI watcher, Claude Code (its words, its take) or the character. */
function noticeSource(notice: ChatNotice, speaker: string, t: Translate): string {
  switch (notice.kind) {
    case 'line':
    case 'welcome':
      return speaker;
    case 'ci-red':
      return t('chat.notice.source.ci');
    case 'quote':
    case 'notify':
    case 'handoff-taken':
      return t('chat.notice.source.claudeCode');
  }
}

/** The CI card's «Чому червоний?»: a busy chip (`aria-disabled` while nothing can be sent, like the chip row). */
export interface CiChip {
  readonly sendable: boolean;
  /** No AI will answer (a disabled chat): a hint beside the chip says it is a template (`ciChipTemplate`). */
  readonly template: boolean;
  readonly onPress: () => void;
}

/**
 * The main text's props: `data-fit` marks what the notice bubble clamps past its cap (`clamp` lines, M4-24), the rest of
 * the card stays whole.
 */
function fitProps(clamp: number | undefined): {
  readonly 'data-fit': '';
  readonly style?: { readonly WebkitLineClamp: number };
} {
  return clamp === undefined ? { 'data-fit': '' } : { 'data-fit': '', style: { WebkitLineClamp: clamp } };
}

/** The first-run welcome's fixed hint rows (MD-07), in reading order. */
const WELCOME_HINTS: readonly MessageKey[] = [
  'chat.notice.welcome.menu',
  'chat.notice.welcome.chat',
  'chat.notice.welcome.tray',
];

/**
 * One dev notice, plain text only (an agent's words and the CI names are never Markdown). The first-run welcome
 * (MD-07) is a notice too: the character's line, the fixed hint rows and «Налаштування» for the optional AI.
 */
function DevNoticeCard({
  notice,
  speaker,
  ciChip,
  onSettings,
  clamp,
  t,
}: {
  notice: ChatNotice;
  /** The character's name: the source of its own lines (`line`, `welcome`). */
  speaker: string;
  ciChip?: CiChip | undefined;
  /** The welcome's «Налаштування» (`chat:open-settings`). */
  onSettings: () => void;
  /** The notice bubble's line clamp of the main text (past the window's cap). */
  clamp?: number | undefined;
  t: Translate;
}) {
  const fit = fitProps(clamp);
  const hintId = useId();
  const welcomeTitleId = useId();
  const clamped = clamp === undefined ? undefined : styles.clamped;
  const tone =
    notice.kind === 'ci-red' || (notice.kind === 'notify' && notice.level !== 'info')
      ? styles.devNoticeWarn
      : notice.kind === 'handoff-taken'
        ? styles.devNoticeOk
        : undefined;
  return (
    <div
      className={cx(styles.devNotice, tone)}
      role="group"
      aria-label={t('chat.notice.by', { source: noticeSource(notice, speaker, t) })}
    >
      {notice.kind === 'line' ? (
        <p {...fit} className={cx(styles.devNoticeLine, clamped)}>
          {notice.say}
        </p>
      ) : null}
      {notice.kind === 'ci-red' ? (
        <>
          <SourceTag>{t('chat.notice.source.ci')}</SourceTag>
          {notice.say === null ? null : <p className={styles.devNoticeLine}>{notice.say}</p>}
          <p {...fit} className={cx(styles.devNoticeText, clamped)}>
            {ciFactsText(t, notice)}
          </p>
          {ciChip === undefined ? null : (
            <>
              <button
                type="button"
                className={cx(styles.chip, styles.devNoticeChip)}
                aria-disabled={ciChip.sendable ? undefined : true}
                aria-describedby={ciChip.template ? hintId : undefined}
                onClick={() => {
                  if (ciChip.sendable) ciChip.onPress();
                }}
              >
                {t('chat.chip.explainCi')}
              </button>
              {ciChip.template ? (
                <p id={hintId} className={styles.devNoticeChipHint}>
                  {t('chat.chip.explainCiTemplate')}
                </p>
              ) : null}
            </>
          )}
        </>
      ) : null}
      {notice.kind === 'quote' ? (
        <>
          <SourceTag>{t('chat.notice.source.claudeCode')}</SourceTag>
          <blockquote {...fit} className={cx(styles.devNoticeQuote, clamped)}>
            {notice.text}
          </blockquote>
        </>
      ) : null}
      {notice.kind === 'notify' ? (
        <>
          <SourceTag>{t('chat.notice.source.notify', { level: t(NOTIFY_LABEL[notice.level]) })}</SourceTag>
          <p {...fit} className={cx(styles.devNoticeText, clamped)}>
            {notice.title}
          </p>
        </>
      ) : null}
      {notice.kind === 'welcome' ? (
        <>
          {/* Never clamped (MD-08): main's window cap for the welcome holds the whole card. */}
          <p className={styles.devNoticeLine}>{notice.say}</p>
          <p id={welcomeTitleId} className={styles.welcomeTitle}>
            {t('chat.notice.welcome.title')}
          </p>
          <ul className={styles.welcomeHints} aria-labelledby={welcomeTitleId}>
            {WELCOME_HINTS.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ul>
          <p className={styles.welcomeAi}>
            <span className={styles.welcomeAiText}>{t('chat.notice.welcome.ai')}</span>
            <button type="button" className={styles.undo} onClick={onSettings}>
              {t('chat.openSettings')}
            </button>
          </p>
        </>
      ) : null}
      {notice.kind === 'handoff-taken' ? (
        <>
          {notice.say === null ? null : <p className={styles.devNoticeLine}>{notice.say}</p>}
          <p {...fit} className={cx(styles.devNoticeText, clamped)}>
            <span aria-hidden="true">✓ </span>
            {t('chat.notice.handoffTaken', { title: notice.title })}
          </p>
        </>
      ) : null}
    </div>
  );
}

const HANDOFF_ERROR: Record<HandoffTransferCode | 'failed', MessageKey> = {
  'unknown-draft': 'chat.handoff.error.unknown-draft',
  'queue-full': 'chat.handoff.error.queue-full',
  secret: 'chat.handoff.error.secret',
  invalid: 'chat.handoff.error.invalid',
  'not-stored': 'chat.handoff.error.not-stored',
  disabled: 'chat.handoff.error.disabled',
  failed: 'chat.handoff.error.failed',
};

type HandoffEnd = Exclude<HandoffState['kind'], 'draft'>;

const HANDOFF_STATE: Record<HandoffEnd, MessageKey> = {
  ready: 'chat.handoff.state.ready',
  taken: 'chat.handoff.state.taken',
  withdrawn: 'chat.handoff.state.withdrawn',
  expired: 'chat.handoff.state.expired',
  cancelled: 'chat.handoff.state.cancelled',
};

/** The ends where the handoff went on to Claude Code (✓, the ok tone); the rest ended without it (✗). */
const HANDOFF_OK: ReadonlySet<HandoffEnd> = new Set(['ready', 'taken']);

/** A handoff card: the editable draft, then what became of it. Ids are scoped by the draft (several cards at once). */
function HandoffCardView({ card, actions, t }: { card: HandoffCard; actions: ChatActions; t: Translate }) {
  // The user's edits live here (a repeated `draft` from main keeps them); what was sent is what stays shown.
  const [title, setTitle] = useState(card.title);
  const [body, setBody] = useState(card.body);
  const id = `handoff-${card.draftId}`;
  const { state } = card;
  const draft = state.kind === 'draft' ? state : undefined;
  const pending = draft?.transfer.kind === 'pending';
  const failed = draft?.transfer.kind === 'failed' ? draft.transfer.code : undefined;
  const blank = title.trim().length === 0 || body.trim().length === 0;
  const fieldError = failed === 'invalid' || failed === 'secret';
  const hint = card.tainted && draft !== undefined;
  const edited = title !== card.title || body !== card.body;
  const transfer = (): void => {
    if (pending || blank) return;
    actions.transferHandoff(card.draftId, title, body);
  };
  /**
   * In a field: Ctrl+Enter transfers; the first Esc in an edited card only leaves the field (the edits stay, the bubble
   * stays open: the page's Esc closes it only when nothing handled the key), the next one closes as usual.
   */
  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return;
    // Not AltGr (Ctrl+Alt on Windows) and not an auto-repeat: one deliberate press transfers once.
    if (event.key === 'Enter' && event.ctrlKey && !event.altKey && !event.repeat) {
      event.preventDefault();
      transfer();
    } else if (event.key === 'Escape' && edited) {
      event.preventDefault();
      event.currentTarget.blur();
    }
  };
  const described = [hint ? `${id}-taint` : undefined, failed === undefined ? undefined : `${id}-error`]
    .filter((part) => part !== undefined)
    .join(' ');
  return (
    <div
      className={cx(styles.handoff, state.kind === 'draft' ? undefined : styles.handoffDone)}
      data-show-top={state.kind === 'draft' ? card.draftId : undefined}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={described.length > 0 ? described : undefined}
    >
      <div className={styles.handoffHead}>
        <h2 id={`${id}-title`} className={styles.handoffTitle}>
          {t('chat.handoff.title')}
        </h2>
        {card.tainted ? <span className={styles.taintBadge}>{t('chat.handoff.tainted')}</span> : null}
      </div>
      {hint ? (
        <p id={`${id}-taint`} className={styles.handoffNote}>
          {t('chat.handoff.taintedHint')}
        </p>
      ) : null}
      {state.kind !== 'draft' ? (
        <>
          <p className={styles.handoffSentTitle}>{title}</p>
          <p className={styles.handoffSentBody}>{body}</p>
          <p className={cx(styles.handoffState, HANDOFF_OK.has(state.kind) && styles.handoffStateOk)}>
            <span aria-hidden="true">{HANDOFF_OK.has(state.kind) ? '✓ ' : '✗ '}</span>
            {t(HANDOFF_STATE[state.kind])}
          </p>
        </>
      ) : (
        <>
          <label className={styles.fieldLabel} htmlFor={`${id}-t`}>
            {t('chat.handoff.field.title')}
          </label>
          <input
            id={`${id}-t`}
            type="text"
            className={styles.field}
            value={title}
            maxLength={HANDOFF_TITLE_MAX}
            readOnly={pending}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={`${id}-shortcuts`}
            onChange={(event) => {
              setTitle(event.target.value);
            }}
            onKeyDown={onFieldKeyDown}
          />
          <label className={styles.fieldLabel} htmlFor={`${id}-b`}>
            {t('chat.handoff.field.body')}
          </label>
          <textarea
            id={`${id}-b`}
            className={cx(styles.field, styles.fieldBody)}
            rows={4}
            value={body}
            maxLength={HANDOFF_BODY_MAX}
            readOnly={pending}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={`${id}-shortcuts`}
            onChange={(event) => {
              setBody(event.target.value);
            }}
            onKeyDown={onFieldKeyDown}
          />
          <p id={`${id}-shortcuts`} className={cx(styles.hint, styles.handoffShortcuts)}>
            {withSlots(t, 'chat.handoff.shortcuts', { transfer: <kbd>Ctrl+Enter</kbd>, leave: <kbd>Esc</kbd> })}
          </p>
          {failed === undefined ? null : (
            <p id={`${id}-error`} className={styles.handoffError}>
              <span aria-hidden="true">✗ </span>
              {t(HANDOFF_ERROR[failed])}
            </p>
          )}
          <div className={styles.handoffActions}>
            <button
              type="button"
              className={shared.primary}
              aria-disabled={pending || blank ? true : undefined}
              onClick={transfer}
            >
              {pending ? t('chat.handoff.transferring') : t('chat.handoff.transfer')}
            </button>
            <button
              type="button"
              className={styles.handoffCancel}
              aria-disabled={pending ? true : undefined}
              onClick={() => {
                if (!pending) actions.cancelHandoff(card.draftId);
              }}
            >
              {t('chat.handoff.cancel')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Copies a whole stored reply. */
function ReplyCopy({ messageId, actions, t }: { messageId: number; actions: ChatActions; t: Translate }) {
  return <CopyButton label="chat.copy" className={styles.copy} onCopy={() => actions.copy(messageId)} t={t} />;
}

/** A history row (memoised: a streamed chunk re-renders the turn, never the stored rows). */
const HistoryRow = memo(function HistoryRow({
  row,
  actions,
  t,
}: {
  readonly row: PayloadOf<'chat:state'>['history'][number];
  readonly actions: ChatActions;
  readonly t: Translate;
}) {
  return row.role === 'user' ? (
    <div className={styles.user}>
      <span className={shared.visuallyHidden}>{t('chat.you')} </span>
      <PlainText text={row.text} />
    </div>
  ) : (
    <div className={styles.assistant}>
      <MessageText text={row.text} messageId={row.id} actions={actions} t={t} />
      <ReplyCopy messageId={row.id} actions={actions} t={t} />
    </div>
  );
});

/** State is not colour alone (UI-GUIDE §1 p. 8): a ✓ / ✗ glyph by outcome, hidden from assistive tech. */
const TRACE_GLYPH: Record<TraceLine['state'], string> = {
  running: '',
  ok: '✓ ',
  duplicate: '✓ ',
  denied: '✗ ',
  unavailable: '✗ ',
  secret: '✗ ',
  full: '✗ ',
  'not-stored': '✗ ',
};

/** Tool calls faster than this show «< 0,1 с» (a rounded «0,0 с» reads as nothing measured). */
const TRACE_FAST_MS = 100;

function Trace({
  line,
  requestId,
  locale,
  actions,
  t,
}: {
  line: TraceLine;
  requestId: string;
  locale: Locale;
  actions: ChatActions;
  t: Translate;
}) {
  const ms = line.ms ?? 0;
  const seconds = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(
    Math.max(ms, TRACE_FAST_MS) / 1000,
  );
  const state =
    line.state !== 'ok'
      ? t(TRACE_LABEL[line.state])
      : t(ms < TRACE_FAST_MS ? 'chat.trace.okFast' : 'chat.trace.ok', { seconds });
  const { factId } = line;
  return (
    <li className={cx(styles.trace, line.state === 'ok' || line.state === 'duplicate' ? styles.traceOk : undefined)}>
      {/* The separator stays on the tool's line when the state wraps. */}
      <span className={styles.traceHead}>
        <Icon name="gear" className={styles.traceIcon} />
        <span className={shared.visuallyHidden}>{t('chat.trace.source.builtin')}</span>
        <span className={styles.tool} title={line.tool}>
          {t(TOOL_LABEL[line.tool])}
        </span>
        <span aria-hidden="true">·</span>
      </span>
      <span className={cx(styles.traceState, TRACE_GLYPH[line.state] === '✗ ' && styles.traceBad)}>
        {TRACE_GLYPH[line.state] === '' ? null : <span aria-hidden="true">{TRACE_GLYPH[line.state]}</span>}
        {state}
      </span>
      {line.state === 'full' ? (
        <button
          type="button"
          className={styles.undo}
          onClick={() => {
            actions.openSettings('memory');
          }}
        >
          {t('chat.trace.openMemory')}
        </button>
      ) : null}
      {factId === null ? null : line.undo === 'none' ? (
        <button
          type="button"
          className={styles.undo}
          onClick={() => {
            actions.undoFact(requestId, line.traceId, factId);
          }}
        >
          {t('chat.trace.undo')}
        </button>
      ) : (
        <span className={styles.undoState}>{t(UNDO_LABEL[line.undo])}</span>
      )}
    </li>
  );
}

function TurnView({
  turn,
  held,
  locale,
  actions,
  t,
}: {
  turn: Turn;
  held: boolean;
  locale: Locale;
  actions: ChatActions;
  t: Translate;
}) {
  const { prompt, status } = turn;
  const asked = prompt.kind === 'text' ? prompt.text : prompt.kind === 'chip' ? t(CHIP_LABEL[prompt.chip]) : undefined;
  const waiting = (status.kind === 'sending' || status.kind === 'thinking') && turn.text.length === 0;
  return (
    <>
      {asked === undefined ? null : (
        <div className={styles.user}>
          <span className={shared.visuallyHidden}>{t('chat.you')} </span>
          <PlainText text={asked} />
        </div>
      )}
      {turn.traces.length === 0 ? null : (
        <ul className={styles.traces}>
          {turn.traces.map((line) => (
            <Trace key={line.traceId} line={line} requestId={turn.requestId} locale={locale} actions={actions} t={t} />
          ))}
        </ul>
      )}
      {waiting ? (
        held ? (
          <p className={styles.note}>{t('chat.disclosure.held')}</p>
        ) : (
          <p className={styles.thinking}>
            <span className={shared.visuallyHidden}>{t('chat.thinking')}</span>
            <span className={styles.dots} aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </p>
        )
      ) : null}
      {turn.text.length === 0 ? null : (
        <div className={styles.assistant}>
          <MessageText
            text={turn.text}
            messageId={status.kind === 'done' ? status.messageId : null}
            streaming={status.kind === 'streaming'}
            actions={actions}
            t={t}
          />
          {status.kind === 'done' && status.messageId !== null ? (
            <ReplyCopy messageId={status.messageId} actions={actions} t={t} />
          ) : null}
        </div>
      )}
      {status.kind === 'error' ? (
        // No role: the log around it announces the line once (a nested alert would read it twice).
        <p className={styles.end}>
          <span>{t(END_LABEL[status.code])}</span>
          {END_DETAIL[status.code] ? (
            <span className={styles.detail}>{t('chat.end.details', { code: status.code })}</span>
          ) : null}
          {status.retryAfterS === null ? null : <Countdown seconds={status.retryAfterS} t={t} />}
          {END_SETTINGS[status.code] ? (
            <button
              type="button"
              className={styles.undo}
              onClick={() => {
                actions.openSettings();
              }}
            >
              {t('chat.openSettings')}
            </button>
          ) : null}
        </p>
      ) : null}
    </>
  );
}

/** The notice bubble's window padding around the bubble (the root's padding: the edge and the drop shadow). */
function rootPadding(root: HTMLElement): number {
  const style = getComputedStyle(root);
  return (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
}

/**
 * The notice bubble (notice mode, M4-17; fitted at M4-24): the newest card alone under the header. The page measures
 * the card's natural height and reports it (`noticeSize`, on change only); main clamps it to `CHAT_NOTICE.minDip`..
 * `maxDip` and fits the window. Past the cap the card's main text gets a line clamp sized to what fits, so the notice
 * never scrolls. The status region mounts empty and the card goes in after, so a screen reader announces it.
 */
function NoticeView({
  rootClass,
  name,
  latest,
  tail,
  hold,
  actions,
  t,
}: {
  rootClass: string;
  name: string;
  latest: DevNotice | undefined;
  tail: ReactNode;
  /** The pointer over the card (`hover`) or keyboard focus inside it (`focus`) began / ended. */
  hold: (source: 'hover' | 'focus', on: boolean) => void;
  actions: ChatActions;
  t: Translate;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const reported = useRef<number | undefined>(undefined);
  const [filled, setFilled] = useState(false);
  const [clamp, setClamp] = useState<{ readonly id: string; readonly lines: number } | undefined>(undefined);
  const id = latest?.id;
  const lines = clamp !== undefined && clamp.id === id ? clamp.lines : undefined;

  useEffect(() => {
    setFilled(true);
  }, []);

  useLayoutEffect(() => {
    const measure = (): void => {
      const root = rootRef.current;
      const bubble = bubbleRef.current;
      const body = bodyRef.current;
      // Nothing to fit before the card is in (an empty bubble would shrink the window only to grow it again).
      if (root === null || bubble === null || body === null || !filled || id === undefined) return;
      // The bubble's height with the body at its full content (the body hides what the window cannot hold).
      const natural = bubble.offsetHeight - body.clientHeight + body.scrollHeight + rootPadding(root);
      if (natural <= 0) return;
      const height = Math.ceil(natural);
      const fit = body.querySelector<HTMLElement>('[data-fit]');
      if (height > CHAT_NOTICE.maxDip && lines === undefined && fit !== null) {
        const lineHeight = Number.parseFloat(getComputedStyle(fit).lineHeight) || 0;
        if (lineHeight > 0) {
          const keep = Math.floor((fit.offsetHeight - (height - CHAT_NOTICE.maxDip)) / lineHeight);
          setClamp({ id, lines: Math.max(1, keep) });
        }
      }
      if (reported.current === height) return;
      reported.current = height;
      actions.noticeSize(height);
    };
    measure();
    void document.fonts.ready.then(measure);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const node of [bubbleRef.current, bodyRef.current?.firstElementChild]) if (node) observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [actions, id, lines, filled]);

  return (
    <div
      ref={rootRef}
      className={rootClass}
      onMouseEnter={() => {
        hold('hover', true);
      }}
      onMouseLeave={() => {
        hold('hover', false);
      }}
      onFocus={() => {
        hold('focus', true);
      }}
      onBlur={(event) => {
        // Focus moving between the card's own controls (close → «Налаштування») keeps the hold.
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        hold('focus', false);
      }}
    >
      <section ref={bubbleRef} className={styles.bubble} aria-label={t('chat.notice.label')}>
        <header className={styles.head}>
          <h1 className={styles.name}>{name}</h1>
          <span className={styles.spacer} />
          <button
            type="button"
            className={styles.headButton}
            aria-label={t('chat.close')}
            title={t('chat.close')}
            onClick={() => {
              actions.close();
            }}
          >
            <Icon name="cross" />
          </button>
        </header>
        <div ref={bodyRef} className={styles.noticeBody} role="status">
          {!filled || latest === undefined ? null : (
            <DevNoticeCard
              notice={latest.notice}
              speaker={name}
              onSettings={() => {
                actions.openSettings();
              }}
              clamp={lines}
              t={t}
            />
          )}
        </div>
      </section>
      {tail}
    </div>
  );
}

export function ChatApp({ chat, translators }: { readonly chat: Chat; readonly translators: Translators }) {
  const { store, actions } = chat;
  const info = useStore(store, (v) => v.info);
  // Main's locale (D-61): the lines main fills into notices and replies match the page's own text. Before the first
  // state nothing renders, so the fallback is never seen.
  const locale: Locale = info?.locale ?? LOCALES[0];
  const t = translators[locale];
  useDocumentLang(info?.locale);
  const turns = useStore(store, (v) => v.turns);
  const notice = useStore(store, (v) => v.notice);
  const draft = useStore(store, (v) => v.draft);
  const sendable = useStore(store, canSend);
  const ciSendable = useStore(store, canSendCi);
  const ciTemplate = useStore(store, ciChipTemplate);
  const running = useStore(store, runningTurn);
  const destination = useStore(store, disclosureNeeded);
  const disclosesDev = useStore(store, disclosureDev);
  const held = useStore(store, heldForDisclosure);
  const devNotices = useStore(store, (v) => v.devNotices);
  const handoffs = useStore(store, (v) => v.handoffs);
  const latestNotice = useStore(store, latestDevNotice);
  const mode = useStore(store, (v) => v.info?.mode);
  const hovered = useRef(false);
  /** Keyboard focus inside the notice card (notice mode): holds it like a hover. */
  const focusedIn = useRef(false);
  /** The draft card whose top was shown (once per card). */
  const shownTop = useRef<string | undefined>(undefined);
  /** Draft cards the user has had in view (the «new draft» chip is for one that never was). */
  const seenDrafts = useRef(new Set<string>());
  /** The newest draft card that came out of view and was never seen: the chip jumps to it. */
  const [unseenDraft, setUnseenDraft] = useState<string | undefined>(undefined);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ackRef = useRef<HTMLButtonElement>(null);
  const disclosureRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);

  useEffect(() => actions.connect(), [actions]);

  // Esc closes the bubble (main hides it and ends the session); one listener for the page's life.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      // An IME uses Esc to cancel its composition; a control that handled Esc itself prevents the default.
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      actions.close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [actions]);

  const shown = info !== undefined;
  const needsAck = destination !== undefined;
  const off = info?.status.kind === 'disabled';
  /** Where focus goes when the page places it: the input, or the disabled card's «Settings» while chat is off. */
  const home = (): void => {
    if (off) settingsRef.current?.focus();
    else inputRef.current?.focus();
  };
  // First focus: the input (or «Settings» while chat is off), or the disclosure's ack when it is needed (then whenever
  // it appears).
  useEffect(() => {
    if (!shown || mode !== 'chat') return;
    if (needsAck) {
      // The card scrolls when the bubble is short (the dev list, 125 %): it opens at its top, the ack keeps the focus.
      ackRef.current?.focus({ preventScroll: true });
      if (disclosureRef.current) disclosureRef.current.scrollTop = 0;
    } else home();
  }, [shown, needsAck, off, mode]);

  // Notice mode: report every hover / focus-within / window focus change (main keeps the bubble while any holds). The
  // hover and focus-within flags are the page's own: forgotten when the mode or the state changes and when the window
  // loses focus (a hidden and re-shown bubble never inherits an old hover; the next mouse move over it says so again).
  useEffect(() => {
    hovered.current = false;
    focusedIn.current = false;
  }, [mode, info]);
  useEffect(() => {
    if (mode !== 'notice') return;
    const report = (): void => {
      actions.holdNotice(hovered.current || focusedIn.current || document.hasFocus());
    };
    const onBlur = (): void => {
      hovered.current = false;
      focusedIn.current = false;
      report();
    };
    window.addEventListener('focus', report);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', onBlur);
    };
  }, [actions, mode]);

  // Focus lost with its control (Stop and the card unmount, Undo turns disabled or goes): back home. A disabled
  // input is never a place to land. Focus the user placed elsewhere (the log, a copy button) is left alone.
  useEffect(() => {
    if (needsAck || mode !== 'chat') return;
    const active = document.activeElement;
    const lost =
      active === null ||
      active === document.body ||
      !active.isConnected ||
      ((active instanceof HTMLButtonElement || active instanceof HTMLTextAreaElement) && active.disabled);
    if (lost) home();
  }, [needsAck, running, sendable, turns, handoffs, off, mode]);

  /**
   * Marks the draft cards in the log's view as seen and offers the chip for the newest one never seen (none when the
   * log has no layout yet). Run after every scroll of the log and every change that moves it.
   */
  const findUnseenDraft = (): void => {
    const log = logRef.current;
    if (!log) return;
    const view = log.getBoundingClientRect();
    let newest: string | undefined;
    for (const card of log.querySelectorAll<HTMLElement>('[data-show-top]')) {
      const id = card.dataset.showTop;
      if (id === undefined) continue;
      const box = card.getBoundingClientRect();
      if (view.height === 0 || (box.bottom > view.top && box.top < view.bottom)) seenDrafts.current.add(id);
      newest = id;
    }
    setUnseenDraft(newest !== undefined && !seenDrafts.current.has(newest) ? newest : undefined);
  };
  const jumpToDraft = (): void => {
    const card =
      unseenDraft === undefined ? null : logRef.current?.querySelector<HTMLElement>(`[data-show-top="${unseenDraft}"]`);
    card?.scrollIntoView({ block: 'start' });
    card?.querySelector<HTMLInputElement>('input')?.focus();
    findUnseenDraft();
  };

  // Keep the newest message in view, again once the web fonts have loaded (they change the line heights). A newest
  // draft card that does not fit shows its top instead, once per card (its title and tainted badge are what to read
  // first; later changes, such as a refused «Передати», keep the bottom where the buttons and the error line are).
  useLayoutEffect(() => {
    const last = logRef.current?.lastElementChild;
    const top = last instanceof HTMLElement ? last.dataset.showTop : undefined;
    const fresh = last instanceof HTMLElement && top !== undefined && top !== shownTop.current ? last : undefined;
    if (fresh !== undefined) shownTop.current = top;
    const toBottom = (): void => {
      const log = logRef.current;
      if (!log) return;
      log.scrollTop = log.scrollHeight;
      if (fresh === undefined || !fresh.isConnected) return;
      const gap = Number.parseFloat(getComputedStyle(log).paddingTop) || 0;
      const over = log.getBoundingClientRect().top + gap - fresh.getBoundingClientRect().top;
      if (over > 0) log.scrollTop -= over;
    };
    toBottom();
    findUnseenDraft();
    void document.fonts.ready.then(() => {
      toBottom();
      findUnseenDraft();
    });
  }, [turns, info?.history, devNotices, handoffs]);

  const history = info?.history;
  const entries = useMemo(
    () => timeline(history ?? [], turns, devNotices, handoffs),
    [history, turns, devNotices, handoffs],
  );
  /** Only the newest CI card explains (main holds one failure: the latest), and only while main still holds it. */
  const latestCi =
    info?.ciFailure === true ? devNotices.findLast((item) => item.notice.kind === 'ci-red')?.id : undefined;

  if (!info) return null;

  const rootClass = cx(
    styles.root,
    info.opaque ? styles.opaque : info.side === 'right' ? styles.tailLeft : styles.tailRight,
  );
  const tail = info.opaque ? null : (
    <svg
      className={styles.tail}
      data-testid="chat-tail"
      viewBox="0 0 27 24"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {/* 6-px steps pointing down and out, drawn for the left side (mirrored by CSS for the right); the fill covers
          the bubble's 3-px edge where the tail joins it. */}
      <path className={styles.tailEdge} d="M18 0H27V24H0V18H6V12H12V6H18Z" />
      <path className={styles.tailFill} d="M21 3H27V21H9V15H15V9H21Z" />
    </svg>
  );

  if (info.mode === 'notice') {
    const hold = (source: 'hover' | 'focus', on: boolean): void => {
      if (source === 'hover') hovered.current = on;
      else focusedIn.current = on;
      actions.holdNotice(hovered.current || focusedIn.current || document.hasFocus());
    };
    return (
      <NoticeView
        rootClass={cx(rootClass, styles.noticeRoot)}
        name={t(info.nameKey)}
        latest={latestNotice}
        tail={tail}
        hold={hold}
        actions={actions}
        t={t}
      />
    );
  }

  const enabled = info.status.kind === 'enabled';
  const name = t(info.nameKey);
  const tag =
    running === undefined
      ? undefined
      : running.status.kind === 'streaming'
        ? t('chat.status.talking')
        : t('chat.status.thinking');
  const greeting =
    info.history.length === 0 && turns.length === 0 ? characterLine(t, info.characterKey, 'greeting') : undefined;
  const blank = draft.trim().length === 0;
  const disclosureLine = characterLine(t, info.characterKey, 'disclosure');
  const disabledLine =
    info.status.kind === 'disabled'
      ? characterLine(t, info.characterKey, DISABLED_MOMENT[info.status.reason])
      : undefined;

  const onInputKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    actions.send();
  };

  return (
    <div className={rootClass}>
      <section className={styles.bubble} aria-label={t('chat.label')}>
        <header className={styles.head}>
          <h1 className={styles.name}>{name}</h1>
          {tag === undefined ? null : <span className={styles.tag}>{tag}</span>}
          <span className={styles.spacer} />
          <button
            type="button"
            className={styles.headButton}
            aria-label={t('chat.new')}
            title={t('chat.new')}
            onClick={() => {
              actions.newChat();
            }}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className={styles.headButton}
            aria-label={t('chat.close')}
            title={t('chat.close')}
            onClick={() => {
              actions.close();
            }}
          >
            <Icon name="cross" />
          </button>
        </header>

        <div className={styles.logWrap}>
          <div
            ref={logRef}
            onScroll={findUnseenDraft}
            role="log"
            aria-live="polite"
            aria-label={t('chat.log')}
            aria-busy={running === undefined ? undefined : true}
            className={styles.log}
            tabIndex={0}
          >
            {greeting === undefined ? null : (
              <div className={styles.assistant}>
                <MessageText text={greeting} actions={actions} t={t} />
              </div>
            )}
            {entries.map((entry) => {
              switch (entry.kind) {
                case 'row':
                  return <HistoryRow key={`row-${String(entry.row.id)}`} row={entry.row} actions={actions} t={t} />;
                case 'turn':
                  return (
                    <TurnView
                      key={`turn-${entry.turn.requestId}`}
                      turn={entry.turn}
                      held={held && isRunning(entry.turn)}
                      locale={locale}
                      actions={actions}
                      t={t}
                    />
                  );
                case 'notice':
                  return (
                    <DevNoticeCard
                      key={`notice-${entry.notice.id}`}
                      notice={entry.notice.notice}
                      speaker={name}
                      onSettings={() => {
                        actions.openSettings();
                      }}
                      ciChip={
                        entry.notice.id === latestCi
                          ? {
                              sendable: ciSendable,
                              template: ciTemplate,
                              onPress: () => {
                                actions.chip('explain-ci');
                              },
                            }
                          : undefined
                      }
                      t={t}
                    />
                  );
                case 'handoff':
                  return (
                    <HandoffCardView key={`handoff-${entry.card.draftId}`} card={entry.card} actions={actions} t={t} />
                  );
              }
            })}
          </div>
          {unseenDraft === undefined ? null : (
            <button type="button" className={cx(styles.chip, styles.jumpChip)} onClick={jumpToDraft}>
              <span aria-hidden="true">↓ </span>
              {t('chat.handoff.jump')}
            </button>
          )}
        </div>

        {destination === undefined ? null : (
          <div ref={disclosureRef} className={styles.card} role="group" aria-labelledby="chat-disclosure-title">
            <h2 id="chat-disclosure-title" className={styles.cardTitle}>
              {t('chat.disclosure.title')}
            </h2>
            {disclosureLine === undefined ? null : <p className={styles.cardLine}>{disclosureLine}</p>}
            <p className={styles.cardBody}>{t('chat.disclosure.body')}</p>
            <p className={styles.destination}>
              <code>{destination}</code>
            </p>
            {disclosesDev ? (
              <>
                <p className={styles.cardBody}>{t('chat.disclosure.dev')}</p>
                <ul className={styles.cardList}>
                  {DISCLOSURE_DEV_ITEMS.map((key) => (
                    <li key={key}>{t(key)}</li>
                  ))}
                </ul>
              </>
            ) : null}
            <button
              ref={ackRef}
              type="button"
              className={shared.primary}
              onClick={() => {
                actions.ackPrivacy();
              }}
            >
              {t('chat.disclosure.ack')}
            </button>
          </div>
        )}

        {info.status.kind === 'disabled' ? (
          <div className={cx(styles.card, styles.cardWarn)} role="group" aria-labelledby="chat-disabled-title">
            <h2 id="chat-disabled-title" className={styles.cardHeading}>
              {t(DISABLED_LABEL[info.status.reason])}
            </h2>
            {disabledLine === undefined ? null : <p className={styles.cardLine}>{disabledLine}</p>}
            <p className={styles.cardBody}>{t('chat.disabled.hint')}</p>
            <button
              ref={settingsRef}
              type="button"
              className={shared.primary}
              onClick={() => {
                actions.openSettings();
              }}
            >
              {t('chat.openSettings')}
            </button>
          </div>
        ) : null}

        <p role="status" className={styles.notice}>
          {notice === undefined ? null : (
            <>
              <span aria-hidden="true">✗ </span>
              {t(noticeKey(notice))}
            </>
          )}
        </p>

        <div role="group" aria-label={t('chat.chips')} className={styles.chips}>
          {BUBBLE_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              className={styles.chip}
              aria-disabled={sendable ? undefined : true}
              onClick={() => {
                if (!sendable) return;
                actions.chip(chip);
              }}
            >
              {t(CHIP_LABEL[chip])}
            </button>
          ))}
        </div>

        <form
          className={styles.composer}
          onSubmit={(event) => {
            event.preventDefault();
            // Send is `aria-disabled` while nothing can be sent; the store's `send` ignores the press then.
            actions.send();
          }}
        >
          <textarea
            ref={inputRef}
            className={styles.input}
            aria-label={t('chat.input')}
            aria-describedby="chat-hint"
            placeholder={t('chat.input.placeholder')}
            rows={2}
            maxLength={USER_MESSAGE_MAX}
            disabled={!enabled}
            value={draft}
            onChange={(event) => {
              actions.setDraft(event.target.value);
            }}
            onKeyDown={onInputKey}
          />
          {/* Keyed: Stop and Send are different controls (a reused node would keep Stop's focus on Send). */}
          {running === undefined ? (
            <button
              key="send"
              type="submit"
              className={styles.send}
              aria-label={t('chat.send')}
              title={t('chat.send')}
              aria-disabled={sendable && !blank ? undefined : true}
            >
              <Icon name="send" />
            </button>
          ) : (
            <button
              key="stop"
              type="button"
              className={styles.send}
              aria-label={t('chat.stop')}
              title={t('chat.stop')}
              onClick={() => {
                actions.abort();
              }}
            >
              <Icon name="stop" />
            </button>
          )}
          <p id="chat-hint" className={styles.hint}>
            {withSlots(t, 'chat.hint', { send: <kbd>Enter</kbd>, newline: <kbd>Shift+Enter</kbd> })}
          </p>
        </form>
      </section>
      {tail}
    </div>
  );
}
