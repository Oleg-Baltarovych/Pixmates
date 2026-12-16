// Dev-only (unpackaged + `--capture-chat=<dir>`, plan M2-21): opens the chat bubble page in a series of fixed states and
// captures only the bubble window, in the light and the dark Windows theme at 100 % and 125 % display scale (M2-24:
// page zoom, `zoomToScale`), each composited over a light and a dark wallpaper, so the bubble is reviewed without
// screenshotting the desktop. Files: `chat-<shot>-<theme>-on-<wallpaper>-<scale>.png`. Each shot is a fresh window with the real page, the
// real preload and the bubble window options (`--compat-mode` shot: the opaque ones), placed by `bubblePlacement` for
// a character standing on the work-area bottom. It is not the controller's window: its `chat:*` messages are refused
// by the IPC router (an unknown sender), so no turn runs; the states and streams are pushed here. Then the app quits.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, nativeTheme, type BrowserWindow } from 'electron';
import type { Locale, Translate } from '../../i18n/translator.ts';
import { BUBBLE_CHIPS, IPC, type ChatState, type PayloadOf } from '../../shared/ipc.ts';
import { CHANNEL } from '../../shared/ipc-channels.ts';
import { CHAT_BUBBLE, CHAT_NOTICE } from '../../content/chat.ts';
import { MCP_SAY_MAX } from '../../content/dev.ts';
import { bubblePlacement } from '../chat/placement.ts';
import { noticeMaxDip } from '../chat/controller.ts';
import { sendEvent } from '../ipc/handle.ts';
import type { Rect } from '../menu/placement.ts';
import { CHAT_OPAQUE_OPTIONS, CHAT_WINDOW_OPTIONS } from '../windows/manager.ts';
import type { PathContext } from '../windows/paths.ts';
import { createSecureWindow } from '../windows/secure.ts';
import {
  CAPTURE_SCALES,
  CAPTURE_WALLPAPERS,
  captureWait,
  compositeOverWallpaper,
  zoomToScale,
} from './capture-menu.ts';

type Stream = PayloadOf<'chat:stream'>;

const DELAY_MS = 4000;
/** After the pushes: font loads and the stream's frame batching are over. */
const SETTLE_MS = 900;
/** The character's shown frame (DIP) at the default size: what the bubble is placed beside. */
const FRAME = { width: 136, height: 159 } as const;

export interface ChatCaptureDeps {
  readonly paths: PathContext;
  readonly workArea: () => Rect;
  readonly t: Translate;
  /** The locale `t` translates with (main's current one): the page's own text follows it. */
  readonly locale: () => Locale;
}

interface Shot {
  readonly name: string;
  /** Where the character stands: left of the bubble (the bubble on its right) or right of it. */
  readonly character: 'left' | 'right';
  readonly opaque?: boolean;
  readonly state: (base: ChatState) => ChatState;
  readonly stream?: readonly Stream[];
  /** Dev notices pushed after the state (M4-17). */
  readonly notices?: readonly PayloadOf<'chat:notice'>[];
  /**
   * The notice bubble in `notice` mode: opened at its cap (`noticeMaxDip`), then fitted to the page's `chat:notice-size`
   * (clamped like main does) — the real measure, so the shot shows the fitted window.
   */
  readonly noticeMode?: boolean;
  /** Pushed last, in this order (M4-18: turns, notices and handoff cards interleaved in time). */
  readonly sequence?: readonly Push[];
  /**
   * M4-18: press the last handoff card's «Передати» by keyboard (Shift+Tab from the focused input past the chip row and
   * «Скасувати»). The capture window is not the controller's, so main refuses the call: the card shows its error line.
   */
  readonly pressTransfer?: boolean;
  /** M4-22: wheel the log to its end before the shot (a tall card's lower part: the handoff card's buttons). */
  readonly scrollToEnd?: boolean;
}

type Push =
  | { readonly kind: 'stream'; readonly payload: Stream }
  | { readonly kind: 'notice'; readonly payload: PayloadOf<'chat:notice'> }
  | { readonly kind: 'handoff'; readonly payload: PayloadOf<'chat:handoff'> };

/** Draft ids for the handoff shots (the contract wants UUIDs). */
const DRAFT_IDS = [
  '0b9d6a4e-3f1c-4a52-9e7d-1c2b3a4d5e60',
  '0b9d6a4e-3f1c-4a52-9e7d-1c2b3a4d5e61',
  '0b9d6a4e-3f1c-4a52-9e7d-1c2b3a4d5e62',
  '0b9d6a4e-3f1c-4a52-9e7d-1c2b3a4d5e63',
  '0b9d6a4e-3f1c-4a52-9e7d-1c2b3a4d5e64',
] as const;

const HANDOFF_BODY = [
  'Допиши тести для src/main/companion/notices.ts:',
  '- кожен вид сповіщення потрапляє в бульбашку;',
  '- цитата береться один раз;',
  '- вимкнені сповіщення нічого не показують.',
].join('\n');

const draftPush = (index: number, title: string, tainted: boolean): Push => ({
  kind: 'handoff',
  payload: { state: 'draft', draftId: DRAFT_IDS[index] ?? DRAFT_IDS[0], title, body: HANDOFF_BODY, tainted },
});

/** Shift+Tab presses from the input to the last card's «Передати»: the chip row (`BUBBLE_CHIPS`), «Скасувати». */
const TO_TRANSFER = BUBBLE_CHIPS.length + 2;

function pressTransfer(win: BrowserWindow): void {
  for (let i = 0; i < TO_TRANSFER; i++) {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] });
  }
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  win.webContents.sendInputEvent({ type: 'char', keyCode: 'Enter' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
}

/**
 * Wheel ticks down, far past any capture's log height, over the log's top (a card's heading, a fraction of the window
 * height): the bubble's middle can be the task textarea, which would take the wheel itself.
 */
const SCROLL_DELTA_Y = -4000;
const SCROLL_AT_Y = 0.15;

/**
 * The notice shots' stand-in for main's `noticeSize` (the router refuses this window as an unknown sender): the page's
 * measure, parsed with the channel's schema and clamped like `ChatController.noticeSize`, refits the window (× zoom).
 */
function fitNotice(win: BrowserWindow, frame: Rect, area: Rect, zoom: number, cap: number): void {
  const schema = IPC[CHANNEL.chatNoticeSize].request;
  win.webContents.ipc.on(CHANNEL.chatNoticeSize, (_event, payload: unknown) => {
    const parsed = schema.safeParse(payload);
    if (!parsed.success || win.isDestroyed()) return;
    const height = Math.min(Math.max(parsed.data.heightDip, CHAT_NOTICE.minDip), cap);
    const { bounds } = bubblePlacement(frame, area, height);
    const tall = Math.round(bounds.height * zoom);
    win.setBounds({
      ...bounds,
      width: Math.round(bounds.width * zoom),
      height: tall,
      y: bounds.y + bounds.height - tall,
    });
  });
}

/** A notice shot's window cap: its newest notice's, like `ChatController` (the welcome's is taller, MD-08). */
function shotNoticeMax(shot: Shot): number {
  const pushed = (shot.sequence ?? []).flatMap((push) => (push.kind === 'notice' ? [push.payload] : []));
  const newest = [...(shot.notices ?? []), ...pushed].at(-1);
  return newest === undefined ? CHAT_NOTICE.maxDip : noticeMaxDip(newest.notice);
}

function scrollToEnd(win: BrowserWindow): void {
  const [width = 0, height = 0] = win.getContentSize();
  const at = { x: Math.round(width / 2), y: Math.round(height * SCROLL_AT_Y) };
  win.webContents.sendInputEvent({ type: 'mouseMove', ...at });
  win.webContents.sendInputEvent({ type: 'mouseWheel', ...at, deltaX: 0, deltaY: SCROLL_DELTA_Y });
}

const HISTORY: ChatState['history'] = [
  { id: 11, role: 'user', text: 'Чому вентилятор так шумить?' },
  {
    id: 12,
    role: 'assistant',
    text: 'Процесор зайнятий на 87 %: найбільше їсть «Video Encoder». Зачекай, доки він закінчить, або закрий його — і стане тихо.',
  },
  { id: 13, role: 'user', text: 'А пам’яті вистачає?' },
];

/** An «explain the copied error» reply (M2-22): every element of the Markdown subset, a code line wider than the bubble. */
const EXPLAIN = [
  '**Причина:** модуль `left-pad` не встановлено — `npm` не знайшов його в `node_modules`.',
  '',
  '1. Перевір, що ти в теці проєкту (там, де `package.json`).',
  '2. Встанови пакет:',
  '3. Запусти ще раз. Якщо не допомогло — *видали* `node_modules` і постав усе заново.',
  '',
  '```bash',
  'npm install left-pad --save',
  'npm ERR! code ENOENT npm ERR! syscall open npm ERR! path C:\\Users\\dev\\project\\package.json',
  '```',
  '',
  'Більше про пакети: [ollama.com/library](https://ollama.com/library).',
].join('\n');

type Trace = Extract<Stream, { kind: 'trace' }>;

const trace = (traceId: number, tool: Trace['tool'], over: Partial<Trace> = {}): Trace => ({
  requestId: 'cap',
  kind: 'trace',
  traceId,
  tool,
  source: 'builtin',
  state: 'running',
  ms: null,
  factId: null,
  ...over,
});

function shots(t: Translate): readonly Shot[] {
  const start: Stream = { requestId: 'cap', kind: 'start' };
  return [
    { name: 'history', character: 'left', state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }) },
    { name: 'greeting', character: 'right', state: (s) => s },
    {
      name: 'thinking',
      character: 'right',
      state: (s) => ({ ...s, history: HISTORY }),
      stream: [start, trace(0, 'get_system_summary', { state: 'ok', ms: 412 }), trace(1, 'get_top_processes')],
    },
    {
      name: 'streaming',
      character: 'left',
      state: (s) => ({ ...s, history: HISTORY }),
      stream: [
        start,
        trace(0, 'get_system_summary', { state: 'ok', ms: 412 }),
        { requestId: 'cap', kind: 'delta', text: 'Вистачає: зайнято 9,8 з 16 ГБ. ' },
        { requestId: 'cap', kind: 'delta', text: 'Найбільше тримає браузер' },
      ],
    },
    {
      name: 'traces',
      character: 'left',
      state: (s) => s,
      stream: [
        start,
        trace(0, 'remember_fact', { state: 'ok', ms: 38, factId: 5 }),
        trace(1, 'remember_fact', { state: 'duplicate', ms: 12 }),
        trace(2, 'remember_fact', { state: 'secret', ms: 9 }),
        trace(3, 'remember_fact', { state: 'full', ms: 7 }),
        trace(4, 'get_disk_usage', { state: 'denied', ms: 0 }),
        trace(5, 'get_network_status', { state: 'unavailable', ms: 3 }),
        trace(6, 'remember_fact', { state: 'not-stored', ms: 4 }),
        {
          requestId: 'cap',
          kind: 'done',
          messageId: 21,
          say: 'Запам’ятала: ти пишеш на TypeScript і любиш темну тему.',
          emotion: 'happy',
          action: null,
        },
      ],
    },
    {
      // M2-22: an «explain» reply in the Markdown subset — cause, numbered steps, a fenced block with a long line.
      name: 'markdown',
      character: 'left',
      state: (s) => s,
      stream: [
        start,
        { requestId: 'cap', kind: 'done', messageId: 31, say: EXPLAIN, emotion: 'neutral', action: null },
      ],
    },
    {
      // The same reply mid-stream: the fence is still open, the caret follows the code.
      name: 'markdown-streaming',
      character: 'right',
      state: (s) => s,
      stream: [start, { requestId: 'cap', kind: 'delta', text: EXPLAIN.slice(0, EXPLAIN.indexOf('--save') + 6) }],
    },
    {
      name: 'busy',
      character: 'right',
      state: (s) => ({ ...s, history: HISTORY }),
      stream: [start, { requestId: 'cap', kind: 'error', code: 'busy', say: t('line.maid.busy'), retryAfterS: 42 }],
    },
    {
      name: 'disclosure',
      character: 'left',
      state: (s) => ({
        ...s,
        status: {
          kind: 'enabled',
          disclosure: { kind: 'needed', destination: 'https://api.anthropic.com', dev: false },
        },
      }),
      stream: [start],
    },
    {
      // M4-15 ai review: a dev feature is on, so the card names the dev data too.
      name: 'disclosure-dev',
      character: 'right',
      state: (s) => ({
        ...s,
        status: {
          kind: 'enabled',
          disclosure: { kind: 'needed', destination: 'https://api.anthropic.com', dev: true },
        },
      }),
      stream: [start],
    },
    {
      name: 'disabled',
      character: 'right',
      state: (s) => ({ ...s, status: { kind: 'disabled', reason: 'no-provider' } }),
    },
    {
      // M4-17: the notice bubble with an agent's quote (shown without focus, auto-hides).
      name: 'notice-quote',
      character: 'left',
      noticeMode: true,
      state: (s) => s,
      notices: [
        {
          id: 'n1',
          notice: { kind: 'quote', text: 'Тести зелені. Можна мерджити, коли переглянеш дифф у src/main/chat.' },
        },
      ],
    },
    {
      // M4-24: a quote past the cap: the window stops at `CHAT_NOTICE.maxDip`, the quote is line-clamped, no scroll.
      name: 'notice-tall',
      character: 'left',
      noticeMode: true,
      state: (s) => s,
      notices: [
        {
          id: 'n10',
          notice: {
            kind: 'quote',
            // `MCP_SAY_MAX` (280) characters: the longest quote an agent may send.
            text: [
              'Готово: переписав парсер журналу CI, тепер він читає лише хвіст логу і прибирає ANSI-коди.',
              'Тести для ci-log-tail.ts зелені, покриття ядра 93 %. Лишилось переглянути дифф',
              'у src/main/companion і вирішити, чи мерджити сьогодні, бо ще треба оновити CONTEXT.md.',
            ]
              .join(' ')
              .slice(0, MCP_SAY_MAX),
          },
        },
      ],
    },
    {
      // M4-24: a red run whose workflow name could not be read: no «без назви» in quotes.
      name: 'notice-ci-unnamed',
      character: 'right',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n11', notice: { kind: 'ci-red', say: null, workflow: null, job: 'check', step: null } }],
    },
    {
      name: 'notice-ci',
      character: 'right',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n2', notice: { kind: 'ci-red', say: null, workflow: 'CI', job: 'check', step: 'pnpm test' } }],
    },
    {
      // M4-22: the notice bubble for each kind the CI / quote shots above do not cover.
      name: 'notice-line',
      character: 'right',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n6', notice: { kind: 'line', say: t('line.maid.helpers') } }],
    },
    {
      name: 'notice-ci-named',
      character: 'left',
      noticeMode: true,
      state: (s) => s,
      notices: [
        {
          id: 'n7',
          notice: {
            kind: 'ci-red',
            say: t('line.maid.ciRedNamed', { job: 'check' }),
            workflow: 'CI',
            job: 'check',
            step: 'pnpm test',
          },
        },
      ],
    },
    {
      name: 'notice-notify',
      character: 'right',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n8', notice: { kind: 'notify', level: 'error', title: 'Збірка упала: pnpm build' } }],
    },
    {
      name: 'notice-handoff',
      character: 'left',
      noticeMode: true,
      state: (s) => s,
      notices: [
        {
          id: 'n9',
          notice: {
            kind: 'handoff-taken',
            say: t('line.maid.handoffTaken'),
            title: 'Дописати тести для notices.ts',
          },
        },
      ],
    },
    {
      // M-DIST MD-08: the first-run welcome card (the character's line, the hint rows, «Налаштування»).
      name: 'notice-welcome',
      character: 'left',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n12', notice: { kind: 'welcome', say: t('line.maid.welcome') } }],
    },
    {
      // M4-22: the open bubble with one CI card: its «Чому червоний?» chip (newest CI card, nothing busy).
      name: 'notice-ci-chip',
      character: 'left',
      state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }),
      notices: [
        {
          id: 'n10',
          notice: {
            kind: 'ci-red',
            say: t('line.maid.ciRedNamed', { job: 'check' }),
            workflow: 'CI',
            job: 'check',
            step: 'pnpm test',
          },
        },
      ],
    },
    {
      // The open bubble: notices land in its log.
      name: 'notice-log',
      character: 'left',
      state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }),
      notices: [
        { id: 'n3', notice: { kind: 'line', say: t('chat.notice.line.ciGreen') } },
        { id: 'n4', notice: { kind: 'notify', level: 'warn', title: 'Потрібен дозвіл на запуск pnpm install' } },
        { id: 'n5', notice: { kind: 'handoff-taken', say: null, title: 'Дописати тести для notices.ts' } },
      ],
    },
    {
      // M4-18: a CI card (with «Чому червоний?»), a turn, a quote that came mid-turn, a notify after it: time order.
      name: 'notice-order',
      character: 'right',
      state: (s) => s,
      sequence: [
        {
          kind: 'notice',
          payload: {
            id: 'o1',
            notice: { kind: 'ci-red', say: null, workflow: 'CI', job: 'check', step: 'pnpm test' },
          },
        },
        { kind: 'stream', payload: start },
        { kind: 'stream', payload: trace(0, 'get_ci_failure', { state: 'ok', ms: 640 }) },
        {
          kind: 'notice',
          payload: { id: 'o2', notice: { kind: 'quote', text: 'Дивлюся тест notices.ts, зараз виправлю.' } },
        },
        {
          kind: 'stream',
          payload: {
            requestId: 'cap',
            kind: 'done',
            messageId: 41,
            say: 'Упав `pnpm test`: тест чекає два сповіщення, а приходить одне.',
            emotion: 'think',
            action: null,
          },
        },
        {
          kind: 'notice',
          payload: { id: 'o3', notice: { kind: 'notify', level: 'info', title: 'Тести знову зелені' } },
        },
      ],
    },
    {
      // M4-18: the draft card after a `draft_handoff` turn (editable title and task).
      name: 'handoff-draft',
      character: 'left',
      state: (s) => s,
      sequence: [
        { kind: 'stream', payload: start },
        { kind: 'stream', payload: trace(0, 'get_dev_status', { state: 'ok', ms: 35 }) },
        { kind: 'stream', payload: trace(1, 'draft_handoff', { state: 'ok', ms: 12 }) },
        {
          kind: 'stream',
          payload: {
            requestId: 'cap',
            kind: 'done',
            messageId: 51,
            say: 'Склала чернетку для Claude Code. Перевір і передай.',
            emotion: 'happy',
            action: null,
          },
        },
        draftPush(0, 'Дописати тести для notices.ts', false),
      ],
    },
    {
      // M4-18: a tainted draft as it comes (its top in view: the badge and the hint).
      name: 'handoff-tainted',
      character: 'left',
      state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }),
      sequence: [draftPush(0, 'Полагодити CI після червоного запуску', true)],
    },
    {
      // M4-18: a tainted draft and a refused «Передати» (the error line; main refuses the capture window).
      name: 'handoff-tainted-error',
      character: 'right',
      state: (s) => s,
      sequence: [draftPush(0, 'Полагодити CI після червоного запуску', true)],
      pressTransfer: true,
    },
    {
      // M4-22: the same tainted draft wheeled to its end: the task, «Скасувати» and «Передати» in view.
      name: 'handoff-tainted-end',
      character: 'left',
      state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }),
      sequence: [draftPush(0, 'Полагодити CI після червоного запуску', true)],
      scrollToEnd: true,
    },
    {
      // M4-18: what became of handoffs: ready, withdrawn, expired, cancelled, taken (tainted: the badge stays).
      name: 'handoff-states',
      character: 'left',
      state: (s) => s,
      sequence: [
        draftPush(0, 'Передано й чекає', false),
        draftPush(1, 'Відкликано', false),
        draftPush(2, 'Застаріла', false),
        draftPush(3, 'Скасована', false),
        draftPush(4, 'Взяв Claude Code', true),
        { kind: 'handoff', payload: { state: 'ready', draftId: DRAFT_IDS[0], handoffId: 1 } },
        { kind: 'handoff', payload: { state: 'ready', draftId: DRAFT_IDS[1], handoffId: 2 } },
        { kind: 'handoff', payload: { state: 'withdrawn', handoffId: 2 } },
        { kind: 'handoff', payload: { state: 'expired', draftId: DRAFT_IDS[2] } },
        { kind: 'handoff', payload: { state: 'cancelled', draftId: DRAFT_IDS[3] } },
        { kind: 'handoff', payload: { state: 'ready', draftId: DRAFT_IDS[4], handoffId: 3 } },
        { kind: 'handoff', payload: { state: 'taken', handoffId: 3 } },
      ],
    },
    {
      name: 'compat',
      character: 'left',
      opaque: true,
      state: (s) => ({ ...s, history: HISTORY.slice(0, 2) }),
    },
  ];
}

function openWindow(paths: PathContext, bounds: Rect, opaque: boolean): Promise<BrowserWindow> {
  const options = opaque ? { ...CHAT_WINDOW_OPTIONS, ...CHAT_OPAQUE_OPTIONS } : CHAT_WINDOW_OPTIONS;
  const win = createSecureWindow({ role: 'chat', paths, window: { ...options, ...bounds } });
  const ready = new Promise<void>((resolve) => {
    win.once('ready-to-show', () => {
      win.setBounds(bounds);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.moveTop();
      win.focus();
      resolve();
    });
  });
  const loaded = new Promise<void>((resolve) => {
    win.webContents.once('did-finish-load', () => {
      resolve();
    });
  });
  return Promise.all([ready, loaded]).then(() => win);
}

export function captureChatForDev(deps: ChatCaptureDeps, dir: string): void {
  const run = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    for (const shot of shots(deps.t)) {
      for (const theme of ['light', 'dark'] as const) {
        for (const scale of CAPTURE_SCALES) {
          nativeTheme.themeSource = theme;
          const area = deps.workArea();
          const x = shot.character === 'left' ? area.x + 80 : area.x + area.width - 80 - FRAME.width;
          const frame = { x, y: area.y + area.height - FRAME.height, ...FRAME };
          const placement = bubblePlacement(
            frame,
            area,
            shot.noticeMode === true ? shotNoticeMax(shot) : CHAT_BUBBLE.heightDip,
          );
          const base: ChatState = {
            status: { kind: 'enabled', disclosure: { kind: 'none' } },
            characterKey: 'pixmates.maid',
            nameKey: 'character.maid.name',
            side: placement.side,
            opaque: shot.opaque === true,
            mode: shot.noticeMode === true ? 'notice' : 'chat',
            // The CI chip shots show a current failure (M4-24: the chip follows it).
            ciFailure: true,
            history: [],
            locale: deps.locale(),
          };
          const win = await openWindow(deps.paths, placement.bounds, shot.opaque === true);
          // try/finally: a failed shot never leaves a topmost capture window behind.
          try {
            // The page keeps its CSS size; the window (DIP) shrinks or grows with the zoom.
            const zoom = zoomToScale(win, scale);
            const { bounds } = placement;
            win.setBounds({
              ...bounds,
              width: Math.round(bounds.width * zoom),
              height: Math.round(bounds.height * zoom),
            });
            if (shot.noticeMode === true) fitNotice(win, frame, area, zoom, shotNoticeMax(shot));
            const targets = (role: string) => (role === 'chat' ? win.webContents : undefined);
            if (!sendEvent(targets, 'chat', CHANNEL.chatState, shot.state(base)))
              console.warn(`[dev] chat capture ${shot.name}: state refused`);
            for (const payload of shot.stream ?? [])
              if (!sendEvent(targets, 'chat', CHANNEL.chatStream, payload))
                console.warn(`[dev] chat capture ${shot.name}: ${payload.kind} refused`);
            for (const payload of shot.notices ?? [])
              if (!sendEvent(targets, 'chat', CHANNEL.chatNotice, payload))
                console.warn(`[dev] chat capture ${shot.name}: notice ${payload.notice.kind} refused`);
            for (const push of shot.sequence ?? []) {
              const sent =
                push.kind === 'stream'
                  ? sendEvent(targets, 'chat', CHANNEL.chatStream, push.payload)
                  : push.kind === 'notice'
                    ? sendEvent(targets, 'chat', CHANNEL.chatNotice, push.payload)
                    : sendEvent(targets, 'chat', CHANNEL.chatHandoff, push.payload);
              if (!sent) console.warn(`[dev] chat capture ${shot.name}: ${push.kind} refused`);
            }
            if (shot.pressTransfer === true) {
              await captureWait(SETTLE_MS);
              pressTransfer(win);
            }
            if (shot.scrollToEnd === true) {
              await captureWait(SETTLE_MS);
              scrollToEnd(win);
            }
            await captureWait(SETTLE_MS);
            const image = await win.webContents.capturePage();
            for (const wallpaper of ['light', 'dark'] as const) {
              const name = `chat-${shot.name}-${theme}-on-${wallpaper}-${String(scale)}`;
              writeFileSync(join(dir, `${name}.png`), compositeOverWallpaper(image, CAPTURE_WALLPAPERS[wallpaper]));
            }
            writeFileSync(
              join(dir, `chat-${shot.name}-${theme}-${String(scale)}.json`),
              JSON.stringify({ bounds: win.getBounds(), cssBounds: bounds, frame, zoom }, null, 2),
            );
          } finally {
            win.destroy();
          }
          await captureWait(300);
        }
      }
    }
    nativeTheme.themeSource = 'system';
    console.log(`[dev] chat captured to ${dir}; quitting`);
  };
  setTimeout(() => {
    run()
      .catch((error: unknown) => {
        nativeTheme.themeSource = 'system';
        console.error(`[dev] chat capture failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      })
      .finally(() => {
        app.quit();
      });
  }, DELAY_MS);
}
