// Main process entry (plan M0-02…07): single instance, app-wide hardening, the three windows, typed IPC,
// the stage overlay with its core, tray and the global toggle hotkey.
import { randomInt, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
} from 'electron';
import { HOTKEY_REPEAT_QUIET_MS } from '../content/behavior.ts';
import { BUILTIN_CHARACTERS } from '../content/characters/index.ts';
import { ciPresenceOf } from '../core/dev/ci.ts';
import { bandOf } from '../core/mood.ts';
import { APP_ID } from '../shared/app.ts';
import { APP_ORIGIN } from '../shared/app-scheme.ts';
import { CONNECTION_FILE_DIR, CONNECTION_FILE_NAME } from '../shared/claude-code.ts';
import { CHANNEL } from '../shared/ipc.ts';
import { WINDOW_ROLES } from '../shared/windows.ts';
import { AI_WORKER_FILE, aiWorkerEnv, aiWorkerForkOptions, startPerfAiLoad } from './ai-host/worker-process.ts';
import { PERF_SWITCH_IGNORED, perfAiSwitch } from './ai-host/perf-switch.ts';
import { connectionFileAllowed } from './companion/connection-file.ts';
import { devOfferOf } from './companion/dev-offer.ts';
import { createDevStatusReader } from './companion/dev-status.ts';
import { type DevCompanion, startDevCompanion } from './companion/wire.ts';
import { createHandoffDrafts } from './companion/handoffs.ts';
import { startPerfAiUnload } from './ai-host/perf-unload.ts';
import { registerAiSettingsIpc } from './ai-host/settings-ipc.ts';
import { createUsageMeter } from './ai-host/usage.ts';
import { createAiWorker } from './ai-host/worker-lifecycle.ts';
import { setMaskedTokens } from './ai/untrusted.ts';
import { createExternalOpener } from './app/external.ts';
import { registerOpenLinkIpc } from './app/open-link-ipc.ts';
import { tzOffsetMin } from './app/time.ts';
import { createToolHost } from './ai-host/tools.ts';
import { argValue as argOf, isTempProfile, perfSeedArg, userDataDirArg } from './app/argv.ts';
import { firstRunWelcome, welcomedOnce } from './app/first-run.ts';
import { devSurfaces } from './app/dev-build.ts';
import { isDebugLaunch } from './app/launch-guard.ts';
import { registerLifecycle } from './app/lifecycle.ts';
import { loadFxAtlas } from './characters/fx-atlas.ts';
import { loadRegistry, type CharacterPack } from './characters/registry.ts';
import { nextCharacter, parseArtLineup, selectCharacters, switchTargets } from './characters/selection.ts';
import { ChatController } from './chat/controller.ts';
import { type PerfChatOpen, startPerfChatOpen } from './chat/perf-open.ts';
import { registerChatIpc } from './chat/ipc.ts';
import { handoffEventOf } from './chat/controller.ts';
import { ChatTurns } from './chat/turns.ts';
import { createLocaleService, systemLocale } from './app/locale.ts';
import { registerLocaleIpc } from './app/locale-ipc.ts';
import { MenuService } from './menu/service.ts';
import { menuState } from './menu/state.ts';
import { IpcRouter } from './ipc/handle.ts';
import { HOTKEYS, HotkeyService, onePerHold } from './services/hotkeys.ts';
import { createWin32Binding } from './sensors/desktop.win32.ts';
import { createSystemReader } from './sensors/system.ts';
import { createWin32SystemBinding } from './sensors/system.win32.ts';
import { TrayService } from './services/tray.ts';
import { trayCharacter, type TrayState } from './services/tray-menu.ts';
import { StageController, stageWindowOptions } from './stage/controller.ts';
import { PERF_WALK_CHECK_MS, perfWalkArg, perfWalkStep } from './stage/perf-walk.ts';
import { connectSensors, ownHandles, type SensingTarget } from './stage/sensing.ts';
import { openDb } from './storage/db.ts';
import { MoodBuffer } from './storage/moods.ts';
import { unsavedStores } from './storage/persistence.ts';
import { openSecrets } from './storage/secrets.ts';
import { openSettings, type Settings } from './storage/settings.ts';
import { APP_SCHEME_PRIVILEGES, handleAppProtocol } from './windows/app-protocol.ts';
import { WindowManager } from './windows/manager.ts';
import { expectedPageUrl, rendererRoot, trustedDevServerUrl, type PathContext } from './windows/paths.ts';
import { hardenSession, hardenWebContents } from './windows/secure.ts';
// Pure and dev-only in use (inside `import.meta.env.DEV` blocks): a production build tree-shakes it (check-build).
import { scenarioArg } from './dev/scenarios.ts';
import { captureLocaleArg } from './dev/capture-locale.ts';
import { createHandoffSeeder, handoffSeedOn } from './dev/handoff-seed.ts';

/** `--name=value` switch of this process, or undefined. */
const argValue = (name: string): string | undefined => argOf(process.argv, name);

function main(): void {
  // Dev-only surfaces need a dev build AND an unpackaged run (app/dev-build.ts); never `app.isPackaged` alone.
  const dev = devSurfaces(app.isPackaged);
  // A production build never runs with a debugger endpoint (rules/security.md).
  if (!dev && isDebugLaunch(process.argv, (name) => app.commandLine.hasSwitch(name))) {
    // exit, not quit: terminate at once so a debugger endpoint has no window while a graceful quit runs.
    app.exit(1);
    return;
  }
  // `--user-data-dir` (perf, tests, a second dev instance) moves Chromium's profile, but not `app.getPath('userData')`,
  // where the lock, settings and the DB live: align it first, so a temp profile never touches the real user data.
  // Read from argv: after `pnpm dev --` Chromium does not parse it as a switch at all. A production switch (perf uses
  // it); only a drive-letter absolute path counts (app/argv.ts, rules/security.md).
  const userDataDir = userDataDirArg(process.argv);
  // The perf switches run only on a temp profile (M4-24 security review): a `--user-data-dir` that is not the default
  // profile. Electron has already applied the switch to `getPath('userData')`, so the default is `appData` + the name.
  const tempProfile = isTempProfile(userDataDir, join(app.getPath('appData'), app.getName()), (path) => {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  });
  if (userDataDir.kind === 'dir') app.setPath('userData', userDataDir.dir);
  else if (userDataDir.kind === 'ignored') console.warn(`[app] --user-data-dir ignored: ${userDataDir.reason}`);
  if (!app.requestSingleInstanceLock()) {
    // exit, not quit: nothing is set up yet, and a graceful quit lets Chromium go on to open the disk / GPU caches
    // the first instance holds ("Unable to move the cache: Access is denied" on stderr, M1-01 follow-up).
    app.exit(0);
    return;
  }
  // Storage only now (plan M1-19/22): a second instance must never inspect or replace the files the first one holds.
  // A DB that is `unavailable` stays so for the session (no retry could reconcile a mood already on stage).
  const userData = app.getPath('userData');
  const log = (message: string): void => {
    console.warn(message);
  };
  const settings = openSettings({ dir: userData, log });
  // The app's one locale (D-61): the Settings choice, else the Windows display language (asked once, after `ready`).
  // The tray, the template and notice lines, the chat prompt and every page read it at use time; `t` is stable and
  // follows a switch.
  // Dev `--capture-locale=<uk|en>` (LS-07): the captures' language, in memory only. The literal `import.meta.env.DEV`
  // lets a production build drop it.
  const captureLocale = import.meta.env.DEV && dev ? captureLocaleArg(argValue('capture-locale')) : undefined;
  if (captureLocale?.kind === 'error') {
    console.error(`[dev] ${captureLocale.error}`);
    app.exit(2);
    return;
  }
  const locale = createLocaleService({
    settings,
    detect: () => systemLocale(app),
    log,
    override: captureLocale?.kind === 'locale' ? captureLocale.locale : undefined,
  });
  const t = locale.t;
  const db = openDb({ dir: userData, log, now: Date.now() });
  const moods = new MoodBuffer({ db, log });
  const unsaved = unsavedStores({ settings, db });
  // The value stays live in each store's `persistence()`: the tray reads it each time its menu opens (M1-23), settings in M5.
  if (unsaved.length > 0) console.warn(`[storage] changes not saved: ${unsaved.join(', ')}`);
  const saveSetting = (change: Partial<Settings>): void => {
    try {
      settings.set(change);
    } catch (error: unknown) {
      // Only a value outside the schema throws (a caller bug); disk errors show in persistence().
      console.error(`[settings] change refused: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  };
  const stored = settings.get();
  // Compat mode (S3, ADR 007): software compositing for GPUs that show black instead of transparency. Before ready.
  const compatMode = process.argv.includes('--compat-mode');
  if (compatMode) app.disableHardwareAcceleration();
  app.setAppUserModelId(APP_ID);
  // Must happen before ready: pages load from app://renderer/<role>/index.html, not file://.
  protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);

  // Every web contents (including any a compromised page might try to create) gets the navigation guards.
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents);
    // Dev-only: renderer console (CSP violations, errors) in the terminal.
    if (dev) {
      contents.on('console-message', ({ level, message }) => {
        console.log(`[renderer:${level}] ${message}`);
      });
    }
  });

  const paths: PathContext = {
    mainDir: import.meta.dirname,
    dev,
    devServerUrl: process.env['ELECTRON_RENDERER_URL'],
  };
  // `--perf-seed=<n>` fixes the core seed (pnpm perf); otherwise a fresh one per run. The seed only drives
  // behaviour (activity choice); never use it for anything security-relevant (tokens, ids, crypto).
  const seed = perfSeedArg(process.argv) ?? randomInt(0, 2 ** 31);

  // Built-in packs (plan M-ART MA-10/11): generated by `pnpm sprites`; outside app.asar when packaged.
  // Keyed on `app.isPackaged`, not `dev`, on purpose: this is a file layout, not a dev surface. A production build run
  // unpackaged (`electron .` on out/, Playwright `_electron` in M6) has no resources/characters under
  // process.resourcesPath (that is Electron's own dist), so `dev` would leave it with no characters.
  const resourcesRoot = app.isPackaged ? process.resourcesPath : join(import.meta.dirname, '..', '..', 'resources');
  const charactersRoot = join(resourcesRoot, 'characters');
  // FX marks atlas (plan M1-16/24): resources/fx beside characters/, served by the app://fx host only.
  const fxRoot = join(resourcesRoot, 'fx');
  const registry = loadRegistry(charactersRoot);
  for (const error of registry.errors) console.warn(`[characters] ${error}`);
  // Checked like a pack (M1-29); a broken FX folder only costs the marks.
  const fxAtlas = loadFxAtlas(fxRoot);
  if (!fxAtlas.ok) console.warn(`[fx] ${fxAtlas.error}; no marks`);
  // Dev-only art lineup (MA-31): `--art-lineup=<ids>`, up to 4 built-ins side by side; rejected when packaged.
  const artLineup = parseArtLineup(process.argv, registry.packs, !dev);
  if (artLineup.kind === 'error') console.error(`[characters] ${artLineup.error}`);
  const lineup = artLineup.kind === 'lineup' ? artLineup.ids : undefined;
  const selection = selectCharacters({
    packs: registry.packs,
    // `--character` (dev / perf) wins over the stored active character.
    requested: argValue('character') ?? stored.activeCharacter,
    lineup,
  });
  if (selection.warning !== undefined) console.warn(`[characters] ${selection.warning}`);
  if (selection.error !== undefined) console.error(`[characters] ${selection.error}`);
  const onStage = selection.characters;

  const displayForStage = () => screen.getPrimaryDisplay();
  const windows = new WindowManager(paths, () => stageWindowOptions(displayForStage()));
  // The chat bubble's controller (M2-18) is built in `ready` (keys, the worker and the clipboard need it); the stage
  // hands it `EndChat` and its post-dispatch sync through these, which do nothing until then.
  let chat: ChatController | undefined;
  /**
   * The dev companion (`companion/wire.ts`), built in `ready` after the chat: its watcher reads presence after every
   * stage dispatch; the core's `Notice` effect → `chat:notice` (bubble log or notice bubble).
   */
  let devCompanion: DevCompanion | undefined;
  /** Settings v4 `welcomed` (MD-07): written once, on the core's `PersistWelcomed` (welcome told or dropped). */
  const markWelcomed = welcomedOnce(stored.welcomed, () => {
    saveSetting({ welcomed: true });
  });
  const stage: StageController = new StageController({
    stage: () => windows.windowOf('stage'),
    display: displayForStage,
    cursor: () => screen.getCursorScreenPoint(),
    now: () => Date.now(),
    tzOffsetMin,
    seed,
    initial: { preset: stored.sizePreset, layer: stored.layer },
    pack: (id) => registry.packs.get(id),
    moods,
    persistActive: (id) => {
      saveSetting({ activeCharacter: id });
    },
    characters: () => onStage,
    onCommit: (pack) => {
      tray?.setCharacter(pack);
    },
    // The menu service is built below; the stage first dispatches after `ready` (attach), when it exists.
    openMenu: (x, y) => menu.open(x, y),
    syncMenu: () => {
      menu.sync();
    },
    endChat: () => {
      chat?.endChat();
    },
    syncChat: () => {
      chat?.sync();
    },
    syncDev: () => {
      const core = stage.core;
      if (core !== undefined) devCompanion?.gitCi?.presence(ciPresenceOf(core));
    },
    notice: (notice) => {
      devCompanion?.notice(notice);
    },
    // The first-run welcome (MD-07) is written on the core's effect, not on the event: a quit before it asks again.
    persistWelcomed: markWelcomed,
    animCycle: lineup !== undefined || (dev && process.argv.includes('--anim-cycle')),
    ...(fxAtlas.ok ? { fx: fxAtlas.atlas } : {}),
  });
  const ipc = new IpcRouter(ipcMain, {
    roleOf: (id) => WINDOW_ROLES.find((role) => windows.windowOf(role)?.webContents.id === id),
    expectedUrl: (role) => expectedPageUrl(role, paths),
  });
  ipc.handle(CHANNEL.ping, ({ nonce }) => ({ nonce, version: app.getVersion() }));
  stage.register(ipc);

  // Tray list and "next" (M1-23): every registered pack, built-ins in roster order; none in the dev lineup.
  const switchable = switchTargets(registry.packs.keys(), lineup !== undefined);
  // Radial menu (M1-25, ADR 015): its gallery = the switch targets, or just the one on stage when there are none.
  const menuGallery = (): CharacterPack[] => {
    const ids = switchable.length > 0 ? switchable : [stage.active].filter((id) => id !== undefined);
    return ids.flatMap((id) => registry.packs.get(id) ?? []);
  };
  const menu: MenuService = new MenuService({
    windows,
    stage,
    workArea: () => displayForStage().workArea,
    gallery: menuGallery,
    switchable: () => switchable,
    locale: locale.current,
    now: () => Date.now(),
    clock: () => performance.now(),
    hideStage: () => {
      if (windows.windowOf('stage')?.isVisible()) toggleStage();
    },
    showSettings: () => {
      windows.showSettings();
    },
    // Dev only: how long a right-click takes to show the window (ADR 015 budget: pre-warm if > 400 ms).
    ...(dev
      ? {
          onLatency: (ms: number) => {
            console.log(`[menu] open → ready-to-show ${ms.toFixed(0)} ms`);
          },
        }
      : {}),
  });
  menu.register(ipc);
  const trayCharacters = switchable.flatMap((id) => {
    const pack = registry.packs.get(id);
    return pack ? [trayCharacter(pack)] : [];
  });
  const switchTo = (id: string): void => {
    stage.requestSwitch(id);
  };
  // From where the stage is heading (a pending target while it loads), so a second press moves past it (SPEC §4.4).
  const switchNext = (): void => {
    const next = nextCharacter(switchable, stage.heading);
    if (next !== undefined) switchTo(next);
  };
  const hotkeys = new HotkeyService(globalShortcut);
  let tray: TrayService | undefined;
  /** Read by the tray each time its menu opens (no snapshot to keep fresh). */
  const trayState = (): TrayState => ({
    stageVisible: windows.windowOf('stage')?.isVisible() ?? false,
    layer: stage.layer,
    preset: stage.preset,
    hotkeys: hotkeys.statuses(),
    characters: trayCharacters,
    active: stage.active,
    unsaved: unsavedStores({ settings, db }).length > 0,
  });
  const toggleStage = (): void => {
    const win = windows.windowOf('stage');
    if (win?.isVisible()) {
      win.hide();
      stage.setShown(false);
    } else {
      (win ?? windows.createStage()).showInactive();
      stage.setShown(true);
    }
  };

  void registerLifecycle(app, {
    ready: () => {
      hardenSession(session.defaultSession);
      locale.start();
      // A switch in Settings (D-61): the tray tooltip and the chat bubble's state follow at once; template lines, notices
      // and the AI reply language read the locale at use time; the menu gets it at its next open (it is never open
      // while Settings has focus).
      const offLocale = locale.onChange(() => {
        tray?.refreshText();
        chat?.stateChanged();
      });
      const devOrigin = trustedDevServerUrl(paths);
      const allowedOrigins = devOrigin === undefined ? [APP_ORIGIN] : [APP_ORIGIN, devOrigin];
      handleAppProtocol(protocol, rendererRoot(paths), {
        characters: {
          root: charactersRoot,
          known: (id, file) => registry.packs.get(id)?.atlas === `sprites/${file}`,
          allowedOrigins,
        },
        fx: { root: fxRoot, allowedOrigins },
      });
      Menu.setApplicationMenu(null); // before any window: no default menu (and its devtools/reload accelerators)
      stage.attach(windows.createStage());
      // Dev `--capture-scenario` (M1-33): the scenario scripts the windows (a fake window top) and the idle time (the
      // sleep override), so the real desktop and user-idle reports never reach the core while it runs. Only when one
      // really runs: a valid name and a `--capture-stage` dir (else the app runs as usual, with real sensors).
      let sensed: SensingTarget = stage;
      const scenarioRuns =
        import.meta.env.DEV &&
        dev &&
        scenarioArg(argValue('capture-scenario')).kind === 'scenario' &&
        argValue('capture-stage') !== undefined;
      // The `dev` scenario (M4-22) captures the notice bubbles its signals ask for, whatever `dev.notices` says.
      const scenarioNotices = scenarioRuns && argValue('capture-scenario') === 'dev';
      if (scenarioRuns) {
        sensed = {
          onSensing: (sink) => {
            stage.onSensing(sink);
          },
          onWindows: () => undefined,
          onUserIdle: () => undefined,
          onPower: (state) => {
            stage.onPower(state);
          },
        };
      }
      // Same tick as ready and attach: the idle sensor listens before any lock could slip by (plan M1-21/22).
      const sensors = connectSensors(sensed, {
        desktop: {
          binding: createWin32Binding,
          toDip: (rect) => screen.screenToDipRect(null, rect),
          workArea: () => displayForStage().workArea,
          ownHandles: () => ownHandles(WINDOW_ROLES.map((role) => windows.windowOf(role)?.getNativeWindowHandle())),
        },
        monitor: powerMonitor,
      });

      const onDisplayChanged = (): void => {
        stage.onDisplayChanged();
        // Work area or scale changed (the stage display may be another one now): the window rects need a re-list.
        sensors.refresh();
      };
      screen.on('display-metrics-changed', onDisplayChanged);
      screen.on('display-added', onDisplayChanged);
      screen.on('display-removed', onDisplayChanged);
      tray = new TrayService(
        t,
        {
          toggleStage,
          switchTo,
          nextCharacter: switchNext,
          showChat: () => {
            chat?.open();
          },
          explainClipboard: () => {
            chat?.explainClipboard();
          },
          showSettings: () => {
            windows.showSettings();
          },
          setLayer: (layer) => {
            stage.setLayer(layer);
            saveSetting({ layer });
          },
          setPreset: (preset) => {
            stage.setPreset(preset);
            saveSetting({ sizePreset: preset });
          },
          nudge: (delta) => {
            stage.nudge(delta);
          },
          quit: () => {
            app.quit();
          },
        },
        trayState,
        onStage[0]?.pack,
        charactersRoot,
      );
      hotkeys.bind('toggle', HOTKEYS.toggle, toggleStage);
      // Windows repeats a held global shortcut: one switch per hold (M1-23 security review).
      hotkeys.bind(
        'next',
        HOTKEYS.next,
        onePerHold(() => Date.now(), HOTKEY_REPEAT_QUIET_MS, switchNext),
      );

      /** Dev `--capture-settings` (M2-23): the capture serves the settings channels over its own fake stores. */
      let settingsCaptured = false;
      // `import.meta.env.DEV` literally here (not only via `dev`): a production build drops this block and its chunks.
      if (import.meta.env.DEV && dev) {
        // Dev-only helpers: open the lazy windows at start; capture the stage over light/dark backdrops.
        if (process.argv.includes('--dev-windows')) {
          chat?.open();
          windows.showSettings();
        }
        const captureDir = argValue('capture-stage');
        if (captureDir !== undefined) {
          // Loaded on demand: dev-build-only chunks.
          // `--capture-scenario=<name>` (M1-33): one behaviour scenario on the real core for every switchable
          // character, captured into `<dir>/<name>/<id>/`; then the app quits.
          const scenario = argValue('capture-scenario');
          if (scenario !== undefined) {
            void import('./dev/capture-scenario.ts').then(({ captureScenarioForDev }) => {
              captureScenarioForDev(
                {
                  stage: () => windows.windowOf('stage'),
                  controller: stage,
                  roster: switchable,
                  chat: () => windows.windowOf('chat'),
                  closeNotice: () => {
                    chat?.close();
                  },
                  quit: () => {
                    app.quit();
                  },
                },
                scenario,
                captureDir,
              );
            });
          } else {
            // `--dev-switches=<n>` (M1-30, `DEV_SWITCHES` bounds): that many «next character» switches, captured,
            // instead of one shot.
            void import('./dev/capture.ts').then(({ captureStageForDev, captureSwitchesForDev, devSwitchCount }) => {
              const switches = devSwitchCount(argValue('dev-switches'));
              if (switches !== undefined) {
                captureSwitchesForDev(() => windows.windowOf('stage'), captureDir, switchNext, switches);
                return;
              }
              const poses = process.argv.includes('--capture-poses')
                ? { character: () => stage.active, scale: () => stage.scale }
                : undefined;
              captureStageForDev(() => windows.windowOf('stage'), captureDir, poses);
            });
          }
        } else {
          if (argValue('dev-switches') !== undefined)
            console.warn('[dev] --dev-switches does nothing without --capture-stage=<dir>');
          if (argValue('capture-scenario') !== undefined)
            console.warn('[dev] --capture-scenario does nothing without --capture-stage=<dir>');
        }
        // `--capture-chat=<dir>` (M2-21): the chat bubble page in fixed states, light + dark.
        const chatCaptureDir = argValue('capture-chat');
        if (chatCaptureDir !== undefined) {
          void import('./dev/capture-chat.ts').then(({ captureChatForDev }) => {
            captureChatForDev(
              { paths, workArea: () => displayForStage().workArea, t, locale: locale.current },
              chatCaptureDir,
            );
          });
        }
        // `--capture-settings=<dir>` (M2-23): the settings window in fixed states (fake stores), light + dark.
        const settingsCaptureDir = argValue('capture-settings');
        if (settingsCaptureDir !== undefined) {
          settingsCaptured = true;
          void import('./dev/capture-settings.ts').then(({ captureSettingsForDev }) => {
            captureSettingsForDev(
              {
                ipc,
                open: () => {
                  windows.showSettings();
                },
                window: () => windows.windowOf('settings'),
                locale: locale.current(),
              },
              settingsCaptureDir,
            );
          });
        }
        // `--capture-menu=<dir>` (M1-31): the radial menu page in fixed states, light + dark, and its open latency.
        const menuCaptureDir = argValue('capture-menu');
        if (menuCaptureDir !== undefined) {
          void import('./dev/capture-menu.ts').then(({ captureMenuForDev }) => {
            captureMenuForDev(
              {
                paths,
                workArea: () => displayForStage().workArea,
                state: (anchor, switching) => {
                  const current = stage.active;
                  return current === undefined
                    ? undefined
                    : menuState({
                        characters: menuGallery(),
                        current,
                        switching,
                        canSwitch: switchable.length > 0,
                        anchor,
                        locale: locale.current(),
                      });
                },
              },
              menuCaptureDir,
            );
          });
        }
      }

      // Built-in AI tools (M2-13): nothing runs at idle — the system reader loads its native binding and starts a timer
      // only inside a tool call. The chat turns hand it the worker's tool calls; the teardown disposes it (a pending
      // process sample ends as unavailable).
      // Dev tools (M4-15): the dev companion is started below (its watcher read through `devCompanion` at call time);
      // the handoff drafts live in memory here (`companion/handoffs.ts`); their card events reach the bubble as
      // `chat:handoff` (M4-16).
      const drafts = createHandoffDrafts({
        store: db.handoffs,
        enabled: () => settings.get().dev.mcp,
        now: () => Date.now(),
        newId: randomUUID,
        onEvent: (event) => {
          chat?.handoff(handoffEventOf(event));
          if (event.kind === 'ready') devCompanion?.changed();
        },
        log,
      });
      const devStatus = createDevStatusReader({
        settings,
        gitCi: () => devCompanion?.gitCi,
        lastAgent: () => devCompanion?.lastAgent() ?? null,
        now: () => Date.now(),
      });
      const ciFailure = async () => (await devCompanion?.gitCi?.failure()) ?? null;
      const aiTools = createToolHost({
        reader: createSystemReader({ loadBinding: createWin32SystemBinding, isOnline: () => net.isOnline() }),
        memory: db,
        wallNow: () => Date.now(),
        log,
        dev: { ciFailure, status: devStatus, drafts },
      });

      // Chat + settings AI channels (M2-17) and the chat itself (M2-18, ADR 017). Keys: `safeStorage` works only after
      // ready; only the chat turns read a key (`getKey`, per turn / probe, into that one worker message); the settings
      // slice has no `getKey`. The AI worker is forked on the first turn or probe and unloads after `AI_UNLOAD_IDLE_MS`
      // with no turn and no bubble window (`ai-host/worker-lifecycle.ts`). All removed by `ipc.dispose()` / the
      // teardown at quit.
      const secrets = openSecrets({ dir: userData, log, safeStorage });
      const clock = (): number => performance.now();
      const worker = createAiWorker({
        fork: () =>
          utilityProcess.fork(
            join(import.meta.dirname, AI_WORKER_FILE),
            [],
            aiWorkerForkOptions(aiWorkerEnv(process.env)),
          ),
        onMessage: (message) => {
          // `perf-loaded` answers only the `--perf-ai-load` path, which runs its own worker.
          if (message.type !== 'perf-loaded') turns.onWorkerMessage(message);
        },
        onLost: () => {
          turns.onWorkerLost();
        },
        clock,
        log,
      });
      // The dev token (live and stored), masked in every prompt data block (M4-24) and in «explain the copied text»
      // before its cut. Read in main at use, never sent over IPC or logged.
      const devTokens = (): readonly string[] => [
        ...(devCompanion?.liveTokens() ?? []),
        ...[secrets.storedDevToken()].filter((t) => t !== null),
      ];
      setMaskedTokens(devTokens);
      const turns: ChatTurns = new ChatTurns({
        settings,
        secrets,
        devTokens,
        db,
        tools: aiTools,
        meter: createUsageMeter(db),
        worker,
        clipboard: {
          readText: () => clipboard.readText(),
          // Any item at all (an image, files): asked only when there is no text, to tell «not text» from «empty».
          hasData: async () => (await clipboard.read()).length > 0,
        },
        character: () => {
          const id = BUILTIN_CHARACTERS.find((builtin) => builtin === stage.active);
          const core = stage.core;
          // Before the stage's core exists (a switch still loading) the mood is unknown: the neutral band.
          return id === undefined ? undefined : { id, moodBand: core ? bandOf(core.mood, Date.now()) : 'mid' };
        },
        body: (event) => {
          stage.chatEvent({ type: 'turn', ...event });
        },
        push: (payload) => {
          chat?.stream(payload);
        },
        stateChanged: () => {
          chat?.stateChanged();
        },
        t,
        dev: {
          offer: () => devOfferOf(settings.get().dev, devCompanion?.gitCi?.hasFailure() ?? false),
          ciFailure,
          conversationEnded: (conversationId) => {
            drafts.dropConversation(conversationId);
          },
        },
        locale: locale.current,
        now: () => Date.now(),
        tzOffsetMin,
        clock,
        newId: randomUUID,
        log,
      });
      // `safeStorage` availability is async (M4-25): the store says `no-secrets` until it is known, so the chat's
      // «cannot chat» state is pushed again once it is (`chat` is assigned below, before this settles).
      void secrets.ready
        .then(() => {
          chat?.stateChanged();
        })
        .catch(() => {
          log('[secrets] chat state not pushed after ready');
        });
      /** `--perf-ai-load` / `--perf-ai-unload` only (M2-20, M2-28): times the bubble's first show. */
      let perfChat: PerfChatOpen | undefined;
      // Dev `--dev-handoff-seed` (D-50 Q7): a sample draft through the real draft store on each chat open. The
      // literal `import.meta.env.DEV` lets a production build drop it and its module.
      const handoffSeed =
        import.meta.env.DEV && handoffSeedOn(process.argv, dev)
          ? createHandoffSeeder({
              drafts,
              conversation: () => turns.currentConversation(),
              locale: locale.current,
              log,
            })
          : undefined;
      chat = new ChatController({
        window: {
          create: (bounds, hooks) => {
            handoffSeed?.windowCreated();
            windows.createChat(bounds, compatMode, {
              ...hooks,
              onReady: () => {
                // Read at show time: the perf open's first attempt creates the window before `perfChat` is assigned.
                perfChat?.shown();
                hooks.onReady();
              },
              onLoad: () => {
                hooks.onLoad();
                handoffSeed?.pageLoaded();
              },
            });
          },
          exists: () => windows.windowOf('chat') !== undefined,
          place: (bounds) => {
            windows.placeChat(bounds);
          },
          show: () => {
            windows.showChat();
            handoffSeed?.chatShown();
          },
          showInactive: () => {
            windows.showChatInactive();
          },
          hide: () => {
            windows.hideChat();
          },
          destroy: () => {
            windows.destroyChat();
          },
          contents: () => windows.windowOf('chat')?.webContents,
        },
        stage,
        workArea: () => displayForStage().workArea,
        opaque: compatMode,
        turns,
        holdWorker: (held) => {
          worker.hold('window', held);
        },
        undoFact: (factId) => aiTools.undoFact(factId),
        writeClipboard: (text) => {
          clipboard.writeText(text).catch((error: unknown) => {
            log(`[chat] copy failed: ${error instanceof Error ? error.name : 'unknown'}`);
          });
        },
        newId: randomUUID,
        openSettings: (section) => {
          windows.showSettings(section);
        },
        drafts,
        // Read at call time: the dev companion is built after the chat.
        ciFailure: () => devCompanion?.gitCi?.hasFailure() ?? false,
        locale: locale.current,
        log,
      });
      const chatController = chat;
      if (!settingsCaptured)
        registerAiSettingsIpc(ipc, {
          settings,
          secrets,
          db,
          now: () => Date.now(),
          tzOffsetMin,
          clock,
          probe: () => turns.probe(),
          changed: () => {
            turns.settingsChanged();
          },
        });
      // Over `--capture-settings` the capture's fake stores answer these channels.
      if (!settingsCaptured) registerLocaleIpc(ipc, locale, clock);
      registerChatIpc(ipc, chatController, clock);
      registerOpenLinkIpc(ipc, createExternalOpener({ openExternal: (url) => shell.openExternal(url), log }), clock);
      // `Ctrl+Shift+Space` (D-38): opens the bubble (a held key opens it once).
      hotkeys.bind(
        'chat',
        HOTKEYS.chat,
        onePerHold(
          () => Date.now(),
          HOTKEY_REPEAT_QUIET_MS,
          () => {
            chatController.open();
          },
        ),
      );

      // `pnpm perf --ai-load` (M2-02, M2-20, ADR 017, D-41): the AI-loaded state — the bubble open (no turn, no key, no
      // request) and an AI worker with its providers built — with its cold start timed several times, so the
      // AI-loaded memory and CPU can be measured. The chat (M2-18) starts its worker lazily instead.
      // `pnpm perf --ai-unload` (M2-28): the same open bubble, but the chat's own worker loaded, then closed and left
      // to the product timers (window destroy, idle unload) — the check that unload returns the app to idle.
      // Both are production switches honoured only with a temp profile (`tempProfile`, rules/security.md).
      const perfSwitch = perfAiSwitch(process.argv, tempProfile);
      if (perfSwitch === 'ignored') console.warn(PERF_SWITCH_IGNORED);
      const perfAiLoad = perfSwitch === 'load';
      const perfAiUnload = perfSwitch === 'unload';
      if (perfAiLoad || perfAiUnload) {
        perfChat = startPerfChatOpen({
          open: () => {
            chatController.open();
          },
          isOpen: () => chatController.isOpen,
          now: () => performance.now(),
          log: (line) => {
            console.log(line);
          },
        });
      }
      const perfAi = perfAiLoad
        ? startPerfAiLoad({
            fork: () =>
              utilityProcess.fork(
                join(import.meta.dirname, AI_WORKER_FILE),
                [],
                aiWorkerForkOptions(aiWorkerEnv(process.env)),
              ),
            now: () => performance.now(),
            log: (line) => {
              console.log(line);
            },
          })
        : undefined;
      // Ordering coupling: `startPerfChatOpen` above must run first. Its open creates the bubble window, which holds
      // the worker (`holdWorker`), so the `perf-load` below forks a held worker and arms no idle unload. The lifecycle
      // arms `AI_UNLOAD_IDLE_MS` on every post/hold change with nothing holding: a load before the hold (the open still
      // retrying at startup) arms it, and the retried open's hold clears it, far inside that timeout.
      const perfUnload = perfAiUnload
        ? startPerfAiUnload({
            load: () => worker.post({ type: 'perf-load' }),
            close: () => {
              chatController.close();
            },
            chatWindow: () => windows.windowOf('chat') !== undefined,
            workerRunning: () => worker.running,
            // A turn asked for, or the bubble no longer open (closed by hand): someone used it — never close it for them.
            userActivity: () => chatController.turnsRequested > 0 || !chatController.isOpen,
            log: (line) => {
              console.log(line);
            },
          })
        : undefined;

      // The dev companion (ADR 018 / 019): listener, git/CI watcher, notices, settings channels, perf dev switches.
      devCompanion = startDevCompanion({
        settings,
        secrets,
        db,
        stage,
        chat: chatController,
        windows,
        ipc: settingsCaptured ? undefined : ipc,
        translate: t,
        devChanged: () => {
          turns.settingsChanged();
        },
        forceNotices: scenarioNotices,
        tempProfile,
        // Never under a temp profile or a perf / capture switch, so those runs never clobber the real file (ADR 021).
        connectionFilePath: connectionFileAllowed(process.argv, tempProfile)
          ? join(app.getPath('appData'), CONNECTION_FILE_DIR, CONNECTION_FILE_NAME)
          : null,
        argv: process.argv,
        env: process.env,
        clock,
        wallNow: Date.now,
        newId: randomUUID,
        log,
      });
      const companion = devCompanion;

      // The first-run welcome (MD-07): asked for on a profile never welcomed, after the dev companion that shows it.
      // Never under `pnpm perf` (criterion 8) nor in a dev stage capture (a wave would change the scripted shots).
      const welcome = firstRunWelcome({ welcomed: stored.welcomed, argv: process.argv, tempProfile });
      const stageCapture = import.meta.env.DEV && dev && argValue('capture-stage') !== undefined;
      if (welcome === 'ask' && !stageCapture) stage.firstRun();
      else if (welcome === 'perf') console.log('[app] first-run welcome suppressed: perf run');

      // `pnpm perf --walk` (M1-34): keep the character crossing its surface so a walk can be measured; the core runs it.
      // Created last, right before the teardown that clears it, so no earlier throw can leave it unregistered.
      const perfWalk = perfWalkArg(process.argv)
        ? setInterval(() => {
            stage.runCore(perfWalkStep);
          }, PERF_WALK_CHECK_MS)
        : undefined;

      return () => {
        // First: the dev companion's settings push, notices, perf runs, watcher and listener (`wire.ts` `close`).
        const companionClosed = companion.close();
        offLocale();
        chatController.dispose();
        worker.dispose();
        aiTools.dispose();
        drafts.clear();
        perfAi?.dispose();
        perfUnload?.dispose();
        perfChat?.dispose();
        screen.removeListener('display-metrics-changed', onDisplayChanged);
        screen.removeListener('display-added', onDisplayChanged);
        screen.removeListener('display-removed', onDisplayChanged);
        clearInterval(perfWalk);
        // No sensor timer, hook or power listener and no wake timer outlive the quit (plan M1-22).
        sensors.dispose();
        menu.dispose();
        stage.dispose();
        tray?.dispose();
        tray = undefined;
        return companionClosed;
      };
    },
    // A second launch only brings the companion back.
    secondInstance: () => {
      windows.createStage().showInactive();
      stage.setShown(true);
    },
    beforeQuit: () => {
      ipc.dispose();
      // After the ready teardown stopped the core and the companion listener closed (its promise settled or timed out):
      // the last moods reach the disk, then the DB closes (WAL checkpoint).
      moods.dispose();
      db.close();
      windows.destroyAll();
    },
    willQuit: () => {
      hotkeys.dispose();
    },
  });
}

main();
