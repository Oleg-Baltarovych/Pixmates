// Dev-only (unpackaged + `--capture-settings=<dir>`, plan M2-23): opens the real settings window (the manager's, so
// the IPC router accepts its sender) in a series of fixed states, light and dark theme, and captures only that window
// — the whole page in a tall window, plus the first screen at the normal size — at 100 % and 125 % display scale (M2-24:
// page zoom, `zoomToScale`; files end in `-<scale>`). The window is opaque, so no wallpaper is composited. The settings channels are served by the
// real handlers (`registerAiSettingsIpc`) over fake in-memory stores whose state each shot sets: no settings file, key,
// database or provider is touched, and no key exists (the «saved» flags are fake). index.ts then skips registering the
// real stores. One shot opens the «Reset keys» confirmation with keyboard input (Tab to the button, Enter). Then the
// app quits.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, nativeTheme, type BrowserWindow } from 'electron';
import { MEMORY_FACTS } from '../../content/ai.ts';
import { localDay } from '../../core/clock.ts';
import { destinationOf } from '../../shared/ai-worker.ts';
import { registerAiSettingsIpc, type AiSettingsDeps } from '../ai-host/settings-ipc.ts';
import { tzOffsetMin } from '../app/time.ts';
import type { IpcRouter } from '../ipc/handle.ts';
import type { StoredFact, UsageRow } from '../storage/db.ts';
import { DEFAULT_SETTINGS, type Settings } from '../storage/settings.ts';
import { CAPTURE_SCALES, captureWait, type CaptureScale, zoomToScale } from './capture-menu.ts';

const DELAY_MS = 3000;
/** After the page's reads and the font loads. */
const SETTLE_MS = 1200;
const WIDTH = 920;
/** Tall enough for the whole AI section and the memory editor in one picture. */
const FULL_HEIGHT = 2300;
const FIRST_SCREEN_HEIGHT = 720;

export interface SettingsCaptureDeps {
  readonly ipc: IpcRouter;
  readonly open: () => void;
  readonly window: () => BrowserWindow | undefined;
}

interface Scenario {
  readonly name: string;
  readonly ai: Partial<Settings['ai']>;
  readonly secrets?: 'available' | 'no-secrets';
  readonly locked?: boolean;
  readonly anthropicKey?: boolean;
  readonly customKey?: boolean;
  readonly facts?: number;
  readonly usage?: 'none' | 'some' | 'unreadable';
  readonly replies?: number;
  /** Also a shot at the normal window size. */
  readonly firstScreen?: boolean;
  /** Open the «Reset keys» confirmation (keyboard) and shoot it. */
  readonly confirm?: boolean;
}

const FACT_TEXTS = [
  'Пише на TypeScript і любить темну тему.',
  'Працює ночами, зранку краще не турбувати.',
  'Має кота на ім’я Байт.',
  'Готується до релізу Pixmates у грудні.',
  'П’є зелений чай без цукру.',
] as const;

const SCENARIOS: readonly Scenario[] = [
  { name: 'empty', ai: {}, usage: 'none', firstScreen: true },
  {
    name: 'haiku',
    ai: { preset: 'haiku' },
    anthropicKey: true,
    facts: 4,
    usage: 'some',
    replies: 26,
    firstScreen: true,
  },
  { name: 'ollama', ai: { preset: 'ollama', model: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434' }, usage: 'some' },
  {
    name: 'custom',
    ai: { preset: 'openai-compatible', model: 'llama-3.3-70b', baseUrl: 'https://llm.example.com/v1' },
    customKey: true,
    facts: 1,
    usage: 'some',
  },
  {
    name: 'locked',
    ai: { preset: 'opus' },
    secrets: 'no-secrets',
    locked: true,
    usage: 'unreadable',
    firstScreen: true,
    confirm: true,
  },
  { name: 'memory-full', ai: { preset: 'haiku' }, anthropicKey: true, facts: MEMORY_FACTS.storedMax, usage: 'some' },
];

const DAY_MS = 86_400_000;

/** Fake stores for one scenario, shaped as `AiSettingsDeps` (the real handlers run over them). */
function depsFor(scenario: Scenario): AiSettingsDeps {
  let ai: Settings['ai'] = { ...DEFAULT_SETTINGS.ai, ...scenario.ai };
  const now = Date.now();
  const today = localDay(now, tzOffsetMin(now));
  const facts: StoredFact[] = Array.from({ length: scenario.facts ?? 0 }, (_, i) => ({
    id: i + 1,
    text: FACT_TEXTS[i % FACT_TEXTS.length] ?? '',
    source: i % 3 === 1 ? 'user' : 'model',
    conversationId: null,
    createdAt: now - i * DAY_MS,
    updatedAt: now - i * DAY_MS,
  }));
  const row = (day: number, input: number, output: number, cost: number, requests: number): UsageRow => ({
    day,
    provider: 'haiku',
    model: 'claude-haiku-5-5',
    requests,
    input,
    cacheRead: 0,
    cacheWrite: 0,
    output,
    costMicroUsd: cost,
  });
  const usage: UsageRow[] =
    scenario.usage === 'some' ? [row(today - 1, 61_200, 4_100, 8_150, 9), row(today, 38_400, 2_650, 5_120, 7)] : [];
  const customOrigin = ai.baseUrl === null ? undefined : destinationOf(ai.baseUrl);
  return {
    settings: {
      get: () => ({ ...DEFAULT_SETTINGS, ai }),
      set: (change) => {
        if (change.ai) ai = change.ai;
      },
    },
    secrets: {
      state: () => scenario.secrets ?? 'available',
      hasKey: (preset, destination) =>
        preset === 'openai-compatible'
          ? scenario.customKey === true && destination !== undefined && destination === customOrigin
          : preset !== 'ollama' && scenario.anthropicKey === true,
      setKey: () => ({ ok: true }),
      clearKey: () => ({ ok: true }),
      locked: () => scenario.locked === true,
      reset: () => ({ ok: true }),
    },
    db: {
      loadMemoryFacts: (limit) => facts.slice(0, limit),
      updateMemoryFact: () => ({ ok: true }),
      deleteMemoryFact: () => true,
      clearMemoryFacts: () => facts.length,
      loadUsage: (from, to) =>
        scenario.usage === 'unreadable' ? undefined : usage.filter((r) => r.day >= from && r.day <= to),
      // The replies hold every token of the month (no failed turns in the shots).
      measuredReplies: () => ({
        replies: scenario.replies ?? 0,
        tokens: usage.reduce((sum, r) => sum + r.input + r.output, 0),
      }),
    },
    now: () => Date.now(),
    tzOffsetMin: () => tzOffsetMin(),
    clock: () => performance.now(),
    probe: () => Promise.resolve({ ok: true }),
    changed: () => undefined,
  };
}

/**
 * Registers the settings channels over a switchable fake (the scenario of the shot in progress) and runs the shots
 * once the app has settled; then quits.
 */
export function captureSettingsForDev(deps: SettingsCaptureDeps, dir: string): void {
  let current: AiSettingsDeps = depsFor(SCENARIOS[0] ?? { name: 'empty', ai: {} });
  // The handlers read their stores through these forwarding slices, so each shot swaps the whole fake.
  registerAiSettingsIpc(deps.ipc, {
    settings: {
      get: () => current.settings.get(),
      set: (change) => {
        current.settings.set(change);
      },
    },
    secrets: {
      state: () => current.secrets.state(),
      hasKey: (preset, destination) => current.secrets.hasKey(preset, destination),
      setKey: (preset, key, destination) => current.secrets.setKey(preset, key, destination),
      clearKey: (preset) => current.secrets.clearKey(preset),
      locked: () => current.secrets.locked(),
      reset: () => current.secrets.reset(),
    },
    db: {
      loadMemoryFacts: (limit) => current.db.loadMemoryFacts(limit),
      updateMemoryFact: (id, text, at) => current.db.updateMemoryFact(id, text, at),
      deleteMemoryFact: (id) => current.db.deleteMemoryFact(id),
      clearMemoryFacts: () => current.db.clearMemoryFacts(),
      loadUsage: (from, to) => current.db.loadUsage(from, to),
      measuredReplies: (from) => current.db.measuredReplies(from),
    },
    now: () => current.now(),
    tzOffsetMin: () => current.tzOffsetMin(),
    clock: () => current.clock(),
    probe: () => current.probe(),
    changed: () => {
      current.changed();
    },
  });

  const openShown = async (height: number, scale: CaptureScale): Promise<BrowserWindow> => {
    deps.open();
    const win = deps.window();
    if (win === undefined) throw new Error('no settings window');
    await new Promise<void>((resolve) => {
      if (win.isVisible()) resolve();
      else
        win.once('show', () => {
          resolve();
        });
    });
    // The page area (not the framed window) is WIDTH × height CSS px at any scale.
    const zoom = zoomToScale(win, scale);
    win.setPosition(0, 0);
    win.setContentSize(Math.round(WIDTH * zoom), Math.round(height * zoom));
    await captureWait(SETTLE_MS);
    return win;
  };
  const shoot = async (win: BrowserWindow, name: string): Promise<void> => {
    const image = await win.webContents.capturePage();
    writeFileSync(join(dir, `${name}.png`), image.toPNG());
  };
  const close = async (win: BrowserWindow): Promise<void> => {
    win.destroy();
    await captureWait(300);
  };
  const press = (win: BrowserWindow, keyCode: string): void => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };

  const run = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    for (const scenario of SCENARIOS) {
      for (const theme of ['light', 'dark'] as const) {
        for (const scale of CAPTURE_SCALES) {
          nativeTheme.themeSource = theme;
          const suffix = `${theme}-${String(scale)}`;
          current = depsFor(scenario);
          const full = await openShown(FULL_HEIGHT, scale);
          try {
            await shoot(full, `settings-${scenario.name}-${suffix}`);
            if (scenario.confirm === true) {
              full.focus();
              // The page focuses its h1 once loaded (M2-29 review); Tab goes on to «Reset keys» (the first control of
              // the section when the file is locked); Space presses it.
              press(full, 'Tab');
              press(full, 'Space');
              await captureWait(SETTLE_MS);
              await shoot(full, `settings-${scenario.name}-confirm-${suffix}`);
            }
          } finally {
            await close(full);
          }
          if (scenario.firstScreen === true) {
            current = depsFor(scenario);
            const first = await openShown(FIRST_SCREEN_HEIGHT, scale);
            try {
              await shoot(first, `settings-${scenario.name}-first-${suffix}`);
            } finally {
              await close(first);
            }
          }
        }
      }
    }
    nativeTheme.themeSource = 'system';
    console.log(`[dev] settings captured to ${dir}; quitting`);
  };
  setTimeout(() => {
    run()
      .catch((error: unknown) => {
        nativeTheme.themeSource = 'system';
        console.error(`[dev] settings capture failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      })
      .finally(() => {
        app.quit();
      });
  }, DELAY_MS);
}
