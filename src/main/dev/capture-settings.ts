// Dev-only (unpackaged + `--capture-settings=<dir>`, plan M2-23): opens the real settings window (the manager's, so
// the IPC router accepts its sender) in a series of fixed states, light and dark theme, and captures only that window
// — the whole page in a tall window, plus the first screen at the normal size — at 100 % and 125 % display scale (M2-24:
// page zoom, `zoomToScale`; files end in `-<scale>`). The window is opaque, so no wallpaper is composited. The settings channels are served by the
// real handlers (`registerAiSettingsIpc`) over fake in-memory stores whose state each shot sets: no settings file, key,
// database or provider is touched, and no key exists (the «saved» flags are fake). index.ts then skips registering the
// real stores. One shot opens the «Reset keys» confirmation with keyboard input (Tab to the button, Enter).
// M4-19: «Dev companion» shots run the real dev handlers (`createDevSettings`) over a fake listener, watcher, handoff
// queue and folder dialog (no socket, no git / gh, no token: the snippets are built with the mask). Each opens the
// section by keyboard (Shift+Tab from the page title to the nav's last item, Space, End) and, for the repo shots, focuses
// «Choose repository» by its selector (`[data-pick-repo]`, through the DevTools protocol's DOM domain: no script runs in
// the page, M4-24) and presses it with Space. Then the app quits.
// M4B-08: `dev-cc-*` shots set the Claude Code status behind the real handlers (connection file state, last event's
// via, both) in a taller window, so the whole section (its «Connect to Claude Code» row first) is in the picture.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, nativeTheme, type BrowserWindow } from 'electron';
import { MEMORY_FACTS } from '../../content/ai.ts';
import { DEV_PLUGIN_PORT } from '../../content/dev.ts';
import { localDay } from '../../core/clock.ts';
import { destinationOf } from '../../shared/ai-worker.ts';
import { registerAiSettingsIpc, type AiSettingsDeps } from '../ai-host/settings-ipc.ts';
import { gitBranchOf } from '../companion/exec.ts';
import type { GhState, WatchIssue } from '../companion/git-ci.ts';
import type { RepoPick } from '../companion/repo-pick.ts';
import type { ConnectionFileState } from '../companion/connection-file.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import type { CompanionStatus } from '../companion/lifecycle.ts';
import { createDevSettings, type DevSettingsDeps } from '../companion/settings-ipc.ts';
import { tzOffsetMin } from '../app/time.ts';
import type { IpcRouter } from '../ipc/handle.ts';
import { createLocaleService } from '../app/locale.ts';
import { registerLocaleIpc } from '../app/locale-ipc.ts';
import type { Locale } from '../i18n.ts';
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
/** The «Dev companion» shots: the page scrolled to its end shows the whole section. */
const DEV_HEIGHT = 1600;
/** The `dev-cc-*` shots: the section with the «Connect to Claude Code» row and the server row, end to end. */
const DEV_CC_HEIGHT = 2100;
/** «Choose repository» (DevSection's `data-pick-repo`). */
const PICK_SELECTOR = 'button[data-pick-repo]';

/**
 * Focuses the first element matching `selector` through the DevTools protocol (DOM.querySelector + DOM.focus): by what
 * the element is, not by how many Tabs away it sits today. Throws when nothing matches (the shot would be wrong).
 */
async function focusSelector(win: BrowserWindow, selector: string): Promise<void> {
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  try {
    const doc: unknown = await cdp.sendCommand('DOM.getDocument', { depth: 0 });
    const rootId = nodeIdOf(doc, 'root');
    const found: unknown = await cdp.sendCommand('DOM.querySelector', { nodeId: rootId, selector });
    const nodeId = nodeIdOf(found);
    if (nodeId === 0) throw new Error(`[dev] settings capture: nothing matches ${selector}`);
    await cdp.sendCommand('DOM.focus', { nodeId });
  } finally {
    cdp.detach();
  }
}

/** `nodeId` of a CDP answer (`{ nodeId }`, or `{ root: { nodeId } }` with `inner`). */
function nodeIdOf(answer: unknown, inner?: 'root'): number {
  const holder = inner === undefined ? answer : (answer as Record<string, unknown> | null)?.[inner];
  const id = (holder as Record<string, unknown> | null)?.nodeId;
  return typeof id === 'number' ? id : 0;
}

export interface SettingsCaptureDeps {
  readonly ipc: IpcRouter;
  readonly open: () => void;
  readonly window: () => BrowserWindow | undefined;
  /** Main's current locale: the page renders in it (`--capture-locale` overrides it, LS-07). */
  readonly locale: Locale;
}

/** A «Dev companion» state: the fakes behind the real dev handlers. */
interface DevScenario {
  readonly features?: Partial<Pick<Settings['dev'], 'hooks' | 'mcp' | 'ci' | 'notices'>>;
  readonly server?: CompanionStatus;
  readonly gh?: GhState;
  readonly repo?: { readonly path: string; readonly slug: string; readonly branch?: string };
  readonly issue?: WatchIssue;
  /** The token or the port changed since the configs were copied. */
  readonly copyAgain?: boolean;
  readonly lastEventAgoMs?: number;
  readonly handoffs?: number;
  /** What the folder dialog + resolve answers; set = the shot presses «Choose repository». */
  readonly pick?: RepoPick;
  /** M4B-08: the Claude Code status; set = the shot uses `DEV_CC_HEIGHT` (the plugin row makes the section taller). */
  readonly claudeCode?: {
    readonly file?: ConnectionFileState;
    readonly last?: { readonly agoMs: number; readonly via: TokenVia };
    readonly both?: boolean;
  };
}

interface Scenario {
  readonly name: string;
  /** A dev shot only (the AI part stays at its defaults). */
  readonly dev?: DevScenario;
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
  /** First-screen shot only, with this element focused (CDP): the «General» radio (LS-07). */
  readonly focus?: string;
}

const FACT_TEXTS = [
  'Пише на TypeScript і любить темну тему.',
  'Працює ночами, зранку краще не турбувати.',
  'Має кота на ім’я Байт.',
  'Готується до релізу Pixmates у грудні.',
  'П’є зелений чай без цукру.',
] as const;

/** A `dev-cc-*` shot: its name, the Claude Code status, the port the fake listener is on (or no listener). */
type CcShot = readonly [string, NonNullable<DevScenario['claudeCode']>, number | 'port-busy'];

/** The plugin's port (`DEV_PLUGIN_PORT`): the cc shots listen there unless they show «another port». */
const CC_PORT = DEV_PLUGIN_PORT;

const CC_SHOTS: readonly CcShot[] = [
  ['none', {}, CC_PORT],
  ['plugin', { last: { agoMs: 2 * 60_000, via: 'plugin' } }, CC_PORT],
  ['manual', { last: { agoMs: 5 * 60_000, via: 'manual' } }, CC_PORT],
  ['both', { last: { agoMs: 60_000, via: 'manual' }, both: true }, CC_PORT],
  ['other-port', { last: { agoMs: 3 * 60_000, via: 'plugin' } }, 47_321],
  ['failed', { file: 'failed' }, CC_PORT],
  ['not-running', { file: 'off' }, 'port-busy'],
];

const SCENARIOS: readonly Scenario[] = [
  // «General» (language switch LS-07): the language row with the checked option focused.
  { name: 'general', ai: {}, usage: 'none', focus: 'input[name="settings-locale"]:checked' },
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
  { name: 'dev-off', ai: {}, dev: {} },
  {
    name: 'dev-listening',
    ai: {},
    dev: {
      features: { hooks: true, mcp: true, ci: true, notices: true },
      server: { kind: 'listening', port: 47_321 },
      gh: 'ok',
      repo: { path: 'C:\\Users\\dev\\code\\pixmates', slug: 'octo-dev/pixmates', branch: 'feat/m4' },
      copyAgain: true,
      lastEventAgoMs: 120_000,
    },
  },
  {
    name: 'dev-repo-confirm',
    ai: {},
    dev: {
      features: { ci: true },
      gh: 'ok',
      pick: { ok: true, repo: { path: 'C:\\Users\\dev\\code\\pixmates', slug: 'octo-dev/pixmates' } },
    },
  },
  {
    name: 'dev-unsupported-repo',
    ai: {},
    dev: { features: { ci: true }, gh: 'ok', pick: { ok: false, code: 'unsupported-repo' } },
  },
  {
    name: 'dev-gh-not-authed',
    ai: {},
    dev: {
      features: { hooks: true, ci: true },
      server: { kind: 'port-busy' },
      gh: 'not-authed',
      repo: { path: 'D:\\work\\api', slug: 'octo-dev/api' },
      issue: 'not-authed',
    },
  },
  {
    name: 'dev-handoffs',
    ai: {},
    dev: {
      features: { mcp: true },
      server: { kind: 'listening', port: 47_321 },
      gh: 'not-installed',
      handoffs: 3,
      lastEventAgoMs: 30 * 60_000,
    },
  },
  // M4B-08: «Connect to Claude Code» (plan M4b criterion 7).
  ...CC_SHOTS.map(([name, claudeCode, port]): Scenario => ({
    name: `dev-cc-${name}`,
    ai: {},
    dev: {
      features: { hooks: true, mcp: true },
      server: port === 'port-busy' ? { kind: 'port-busy' } : { kind: 'listening', port },
      gh: 'ok',
      ...(claudeCode.last === undefined ? {} : { lastEventAgoMs: claudeCode.last.agoMs }),
      claudeCode,
    },
  })),
];

const HANDOFF_TITLES = [
  'Полагодити падіння тесту store.test.ts',
  'Виправити крок lint у CI',
  'Оновити README після релізу',
] as const;

/** The dev handlers' fakes for one scenario (`createDevSettings` runs over them). */
function devDepsFor(dev: DevScenario = {}): DevSettingsDeps {
  let stored: Settings['dev'] = {
    ...DEFAULT_SETTINGS.dev,
    ...dev.features,
    port: dev.server?.kind === 'listening' ? dev.server.port : null,
    repo: dev.repo === undefined ? null : { path: dev.repo.path, slug: dev.repo.slug },
  };
  const server = dev.server ?? { kind: 'off' };
  const now = Date.now();
  const branch = dev.repo?.branch === undefined ? null : gitBranchOf(dev.repo.branch);
  return {
    settings: {
      get: () => ({ ...DEFAULT_SETTINGS, dev: stored }),
      set: (change) => {
        if (change.dev) stored = change.dev;
      },
    },
    secrets: { devTokenState: () => (server.kind === 'no-secrets' ? 'no-secrets' : 'available') },
    companion: {
      status: () => server,
      sync: () => Promise.resolve(server),
      newPort: () => Promise.resolve(server),
      rotateToken: () => Promise.resolve({ ok: true }),
      // The capture never copies; the mask stands in for the token (the page gets masked snippets anyway).
      config: () => (server.kind === 'listening' ? { port: server.port, token: 'capture-token' } : null),
      configEpoch: () => (dev.copyAgain === true ? 1 : 0),
      pluginConfig: () => null,
    },
    connectionFile: {
      state: () => dev.claudeCode?.file ?? 'written',
      check: () => Promise.resolve(dev.claudeCode?.file ?? 'written'),
    },
    claudeCode: () => {
      const last = dev.claudeCode?.last;
      return {
        last: last === undefined ? null : { at: now - last.agoMs, via: last.via },
        both: dev.claudeCode?.both === true,
      };
    },
    gitCi: () => ({
      sync: () => undefined,
      status: () => ({
        watching: stored.ci && stored.repo !== null && dev.issue === undefined,
        gh: dev.gh ?? 'unknown',
        issue: dev.issue ?? null,
      }),
      checkGh: () => Promise.resolve(dev.gh ?? 'unknown'),
      probe: () =>
        Promise.resolve(
          dev.issue === undefined || dev.issue === null || dev.issue === 'no-branch' || dev.issue === 'invalid'
            ? { kind: 'ok', branch, dirty: 0 }
            : { kind: 'error', code: dev.issue },
        ),
      resolveRepo: () => Promise.resolve(dev.pick ?? { ok: false, code: 'not-repo' }),
      confirmRepo: () => ({ ok: false, code: 'no-pending' }),
      clearRepo: () => undefined,
    }),
    handoffs: {
      listForSettings: () =>
        HANDOFF_TITLES.slice(0, dev.handoffs ?? 0).map((title, i) => ({
          id: i + 1,
          title,
          createdAt: now - (i + 1) * 47 * 60_000,
          tainted: i === 1,
          status: 'ready' as const,
        })),
      withdraw: () => true,
    },
    pickFolder: () => Promise.resolve('C:\\capture'),
    writeClipboard: () => undefined,
    lastEventAt: () => (dev.lastEventAgoMs === undefined ? null : now - dev.lastEventAgoMs),
    devChanged: () => undefined,
    withdrawn: () => undefined,
    push: () => undefined,
    hasWindow: () => false,
    now: () => Date.now(),
    clock: () => performance.now(),
  };
}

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
      setKey: () => Promise.resolve({ ok: true }),
      clearKey: () => Promise.resolve({ ok: true }),
      locked: () => scenario.locked === true,
      reset: () => Promise.resolve({ ok: true }),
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

  // «General» (LS-04): the real handlers over an in-memory locale (a switch in a shot never reaches the settings file).
  let fakeLocale: Locale | null = null;
  registerLocaleIpc(
    deps.ipc,
    createLocaleService({
      settings: {
        get: () => ({ locale: fakeLocale }),
        set: (change) => {
          fakeLocale = change.locale;
        },
      },
      detect: () => ({ locale: deps.locale, source: 'system' }),
      log: () => undefined,
    }),
    () => performance.now(),
  );

  // The dev section's handlers over the scenario's fakes (read through `currentDev` at call time).
  let currentDev = devDepsFor();
  createDevSettings({
    settings: {
      get: () => currentDev.settings.get(),
      set: (change) => {
        currentDev.settings.set(change);
      },
    },
    secrets: { devTokenState: () => currentDev.secrets.devTokenState() },
    companion: {
      status: () => currentDev.companion.status(),
      sync: () => currentDev.companion.sync(),
      newPort: () => currentDev.companion.newPort(),
      rotateToken: () => currentDev.companion.rotateToken(),
      config: () => currentDev.companion.config(),
      configEpoch: () => currentDev.companion.configEpoch(),
      pluginConfig: () => currentDev.companion.pluginConfig(),
    },
    connectionFile: {
      state: () => currentDev.connectionFile.state(),
      check: (expected) => currentDev.connectionFile.check(expected),
    },
    claudeCode: () => currentDev.claudeCode(),
    gitCi: () => currentDev.gitCi(),
    handoffs: {
      listForSettings: (now) => currentDev.handoffs.listForSettings(now),
      withdraw: (id) => currentDev.handoffs.withdraw(id),
    },
    pickFolder: () => currentDev.pickFolder(),
    writeClipboard: () => undefined,
    lastEventAt: () => currentDev.lastEventAt(),
    devChanged: () => undefined,
    withdrawn: () => undefined,
    push: () => undefined,
    hasWindow: () => false,
    now: () => Date.now(),
    clock: () => performance.now(),
  }).register(deps.ipc);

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
  const press = (win: BrowserWindow, keyCode: string, modifiers: 'shift'[] = []): void => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };

  const run = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    for (const scenario of SCENARIOS) {
      for (const theme of ['light', 'dark'] as const) {
        for (const scale of CAPTURE_SCALES) {
          nativeTheme.themeSource = theme;
          const suffix = `${theme}-${String(scale)}`;
          current = depsFor(scenario);
          currentDev = devDepsFor(scenario.dev);
          if (scenario.dev !== undefined) {
            const win = await openShown(scenario.dev.claudeCode === undefined ? DEV_HEIGHT : DEV_CC_HEIGHT, scale);
            try {
              win.focus();
              // The page title has focus; Shift+Tab = the nav's last item («Dev companion»), Space focuses the section.
              press(win, 'Tab', ['shift']);
              press(win, 'Space');
              // End scrolls the page body (the focused heading's scroller) to the section, which ends the page.
              press(win, 'End');
              await captureWait(SETTLE_MS / 2);
              if (scenario.dev.pick !== undefined) {
                await focusSelector(win, PICK_SELECTOR);
                press(win, 'Space');
                await captureWait(SETTLE_MS);
              }
              await shoot(win, `settings-${scenario.name}-${suffix}`);
            } finally {
              await close(win);
            }
            continue;
          }
          if (scenario.focus !== undefined) {
            const win = await openShown(FIRST_SCREEN_HEIGHT, scale);
            try {
              win.focus();
              await focusSelector(win, scenario.focus);
              await captureWait(SETTLE_MS / 2);
              await shoot(win, `settings-${scenario.name}-${suffix}`);
            } finally {
              await close(win);
            }
            continue;
          }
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
