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
import type { Translate } from '../../i18n/translator.ts';
import type { ChatState, PayloadOf } from '../../shared/ipc.ts';
import { CHANNEL } from '../../shared/ipc-channels.ts';
import { CHAT_BUBBLE, CHAT_NOTICE } from '../../content/chat.ts';
import { bubblePlacement } from '../chat/placement.ts';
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
  /** The notice bubble: the shorter window (`CHAT_NOTICE.heightDip`) in `notice` mode. */
  readonly noticeMode?: boolean;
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
      name: 'notice-ci',
      character: 'right',
      noticeMode: true,
      state: (s) => s,
      notices: [{ id: 'n2', notice: { kind: 'ci-red', say: null, workflow: 'CI', job: 'check', step: 'pnpm test' } }],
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
            shot.noticeMode === true ? CHAT_NOTICE.heightDip : CHAT_BUBBLE.heightDip,
          );
          const base: ChatState = {
            status: { kind: 'enabled', disclosure: { kind: 'none' } },
            characterKey: 'pixmates.maid',
            nameKey: 'character.maid.name',
            side: placement.side,
            opaque: shot.opaque === true,
            mode: shot.noticeMode === true ? 'notice' : 'chat',
            history: [],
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
            const targets = (role: string) => (role === 'chat' ? win.webContents : undefined);
            if (!sendEvent(targets, 'chat', CHANNEL.chatState, shot.state(base)))
              console.warn(`[dev] chat capture ${shot.name}: state refused`);
            for (const payload of shot.stream ?? [])
              if (!sendEvent(targets, 'chat', CHANNEL.chatStream, payload))
                console.warn(`[dev] chat capture ${shot.name}: ${payload.kind} refused`);
            for (const payload of shot.notices ?? [])
              if (!sendEvent(targets, 'chat', CHANNEL.chatNotice, payload))
                console.warn(`[dev] chat capture ${shot.name}: notice ${payload.notice.kind} refused`);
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
