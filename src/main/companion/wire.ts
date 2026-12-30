// The dev companion's wiring in main (moved out of `index.ts` at M4-24), built in `ready` after the chat:
// - the loopback listener (ADR 018, M4-09): up only while `dev.hooks` or `dev.mcp` is on (both off by default, so
//   nothing listens and no token is made). A hook call becomes an agent signal on its session slot (`hook-signals.ts`,
//   M4-10) and goes to the stage; MCP `say` / `notify` texts wait in `quotes` for the notice (M4-17); the handoff queue
//   is the DB (M4-12);
// - the git/CI watcher (ADR 019, M4-14): polls only while `dev.ci` is on with a picked repo and the user is here
//   (asleep / locked / suspended pause it via the stage's `syncDev`); hook signals keep its active cadence. The
//   runner's cwd is the app's own folder (never the repo). A runner that cannot be built (a non drive-absolute install
//   path) leaves the feature off rather than failing the launch; `startGitCi` closes a half-started one;
// - the Claude Code connection file (ADR 021 §1, M4B-05): written from the listener's plugin config, removed when
//   nothing listens and at quit once the listener stops accepting (only if its pid is ours); never on a temp profile or under
//   the perf / capture switches (`connectionFilePath` null);
// - the notices (M4-17) and the settings' «Dev companion» channels (M4-16);
// - `--perf-dev-companion` (M4-01 spike, M4-23 `pnpm perf --dev`): its own loopback listener (per-run token) up, one
//   hook burst into the stage, then one MCP call to itself that loads the SDK chunk, so «listening», «after the burst»
//   and «after the first MCP call» can be measured on the packaged build; `--perf-dev-ci-repo=` also picks that repo
//   and turns the real watcher on, over `perfDevSettings` (memory only: the pick and `dev.ci` never reach the settings
//   file). A production switch honoured only with a temp profile (rules/security.md).
// `close()` is the one teardown of all of it, in its order.
import { dirname } from 'node:path';
import { clipboard, dialog } from 'electron';
import { DEV_PLUGIN_PORT, LOCAL_SERVER, LOCAL_SERVER_CLOSE_MAX_MS } from '../../content/dev.ts';
import { ciPresenceOf } from '../../core/dev/ci.ts';
import type { DevSignal, Notice } from '../../core/dev/signals.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import type { WelcomeNotice } from '../../core/types.ts';
import { CHANNEL } from '../../shared/ipc.ts';
import { settledWithin } from '../app/lifecycle.ts';
import type { ChatController } from '../chat/controller.ts';
import { type IpcRouter, sendEvent } from '../ipc/handle.ts';
import type { StageController } from '../stage/controller.ts';
import type { Db } from '../storage/db.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { SettingsStore } from '../storage/settings.ts';
import type { WindowManager } from '../windows/manager.ts';
import { createConnectionFile, nodeConnectionFs } from './connection-file.ts';
import { createDevEvents } from './dev-events.ts';
import type { LastAgentEvent } from './dev-status.ts';
import { createExecRunner } from './exec.ts';
import { type CiPollTrace, ciPollLine, createGitCi, type GitCi, startGitCi } from './git-ci.ts';
import { createHookSink } from './hook-signals.ts';
import { createHookRoutes } from './hooks-route.ts';
import { createCompanionServer } from './lifecycle.ts';
import { mcpRoute } from './mcp-route.ts';
import { createNotices, type NoticesDeps } from './notices.ts';
import { createPendingQuotes } from './pending-quotes.ts';
import { perfCiWatch, perfDevSettings, startPerfDevCompanion } from './perf-companion.ts';
import { PERF_DEV_IGNORED, perfDevCiRepo, perfDevSwitch } from './perf-switch.ts';
import { createDevSettings, type DevSettings } from './settings-ipc.ts';

export interface DevCompanionDeps {
  readonly settings: SettingsStore;
  readonly secrets: SecretsStore;
  readonly db: Pick<Db, 'handoffs'>;
  readonly stage: Pick<StageController, 'devEvent' | 'core' | 'active'>;
  readonly chat: Pick<ChatController, 'handoff' | 'showNotice' | 'ciChanged'>;
  readonly windows: Pick<WindowManager, 'windowOf'>;
  /** The settings channels' router; undefined while `--capture-settings` serves them over its fake stores. */
  readonly ipc: IpcRouter | undefined;
  readonly translate: NoticesDeps['translate'];
  /** The dev features changed: the chat's state (the disclosure's dev line). */
  readonly devChanged: () => void;
  /** Notices shown whatever `dev.notices` says (the `dev` capture scenario, M4-22). */
  readonly forceNotices: boolean;
  /** `isTempProfile`: the perf switches run only on a temp profile. */
  readonly tempProfile: boolean;
  /**
   * `<appData>/Pixmates/claude-code.json`, or null when this run must not write it (`connectionFileAllowed`: a temp
   * profile, a perf or capture switch).
   */
  readonly connectionFilePath: string | null;
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** Monotonic clock (ms). */
  readonly clock: () => number;
  /** Wall-clock ms (`Date.now` at the wiring site): the last event, `get_handoff`'s take, the settings' times. */
  readonly wallNow: () => number;
  readonly newId: () => string;
  readonly log: (line: string) => void;
}

export interface DevCompanion {
  /** The watcher; undefined when its runner could not be built (the feature stays off). */
  readonly gitCi: GitCi | undefined;
  /** The last Claude Code agent hook event (`get_dev_status`). */
  lastAgent(): LastAgentEvent | null;
  /** Something the settings' «Dev companion» view shows may have changed. */
  changed(): void;
  /** The core's `Notice` effect (a dev notice or the first-run welcome, MD-07); nothing after `close()`. */
  notice(notice: Notice | WelcomeNotice): void;
  /** The listener's live tokens, stored and plugin (the prompt / clipboard masks, M4-18, ADR 021 §2); main only. */
  liveTokens(): readonly string[];
  /** Quit: everything stopped in order; settles once the listener closed, bounded by `LOCAL_SERVER_CLOSE_MAX_MS`. */
  close(): Promise<void>;
}

export function startDevCompanion(deps: DevCompanionDeps): DevCompanion {
  const { settings, secrets, db, stage, chat, windows, clock, wallNow, log } = deps;
  // Built last (below); events before that have no section to tell.
  let devSettings: DevSettings | undefined = undefined;
  let closed = false;

  const perfDevRun = perfDevSwitch(deps.argv, deps.tempProfile);
  if (perfDevRun === 'ignored') log(PERF_DEV_IGNORED);
  const perfCiRepo = perfDevRun === 'run' ? perfDevCiRepo(deps.argv) : undefined;
  const perfCiSettings = perfCiRepo === undefined ? undefined : perfDevSettings(settings);
  const core = stage.core;
  const gitCi = startGitCi(
    () =>
      createGitCi({
        runner: createExecRunner({ env: deps.env, cwd: dirname(process.execPath), log }),
        settings: perfCiSettings ?? settings,
        now: clock,
        wallNow,
        signal: (signal) => {
          stage.devEvent(signal);
        },
        log,
        // Dev build only: one `[dev] ci poll …` line per poll (M4-25); a production build drops it.
        ...(import.meta.env.DEV
          ? {
              devTrace: (trace: CiPollTrace) => {
                log(ciPollLine(trace));
              },
            }
          : {}),
        onChange: () => {
          devSettings?.changed();
          // The CI card's chip follows the held failure (`chat:state.ciFailure`).
          chat.ciChanged();
        },
      }),
    core === undefined ? null : ciPresenceOf(core),
  );
  if (gitCi === undefined) log('[companion] git/CI runner unavailable');

  /** Hook / MCP events and handoff takes; closed first at quit, so a call in flight reaches nothing disposed. */
  const events = createDevEvents({
    stage,
    chat,
    handoffs: db.handoffs,
    agent: () => {
      gitCi?.agent();
    },
    changed: () => {
      devSettings?.changed();
    },
    wallNow,
  });
  const onEvent = (signal: DevSignal, from: 'hook' | 'mcp', via: TokenVia): void => {
    events.onEvent(signal, from, via);
  };

  // stdout, not `log` (stderr): `tools/perf.ts` reads the `PERF_DEV_LOG` marks from the app's stdout.
  const perfLog = (line: string): void => {
    console.log(line);
  };
  const perfDev =
    perfDevRun === 'run'
      ? startPerfDevCompanion({
          now: () => performance.now(),
          log: perfLog,
          onSignal: (signal) => {
            stage.devEvent(signal);
            // As a real hook would: the burst keeps the watcher's active cadence (temp profile only, and with
            // `--perf-dev-ci-repo=` the watcher is the perf run's own, over `perfDevSettings`).
            gitCi?.agent();
          },
        })
      : undefined;
  // Kept (never rejects) for the quit's bounded wait; `close` sets `closed` first, so a pick that ends after it
  // writes, syncs and logs nothing.
  const perfCi =
    perfCiRepo === undefined || perfCiSettings === undefined
      ? undefined
      : perfCiWatch(perfCiRepo, { gitCi, settings: perfCiSettings, closed: () => closed, log: perfLog });

  const quotes = createPendingQuotes();
  const notices = createNotices({
    enabled: () => deps.forceNotices || settings.get().dev.notices,
    active: () => stage.active,
    translate: deps.translate,
    ciNames: (runId) => gitCi?.failureNames(runId) ?? null,
    quotes,
    show: (id, notice) => {
      chat.showNotice(id, notice);
    },
    newId: deps.newId,
    log,
  });
  const connectionFile = createConnectionFile({
    path: deps.connectionFilePath,
    pid: process.pid,
    fs: nodeConnectionFs,
    log,
  });
  const companion = createCompanionServer({
    settings,
    secrets,
    hookRoutes: createHookRoutes(
      createHookSink({
        now: clock,
        onSignal: (signal, via) => {
          onEvent(signal, 'hook', via);
        },
      }),
    ),
    mcpRoute: mcpRoute({
      now: clock,
      wallNow,
      signal: (signal, via) => {
        onEvent(signal, 'mcp', via);
      },
      quotes,
      // The card of a taken handoff (by its row id) and the settings' queue follow the take.
      handoffs: { takeOldest: (now) => events.takeOldest(now) },
      log,
    }),
    limits: LOCAL_SERVER,
    preferredPort: DEV_PLUGIN_PORT,
    onConfig: (config) => (config === null ? connectionFile.remove() : connectionFile.write(config)),
    now: clock,
    log,
  });
  void companion.sync();
  const section = createDevSettings({
    settings,
    secrets,
    companion,
    gitCi: () => gitCi,
    handoffs: db.handoffs,
    pickFolder: async () => {
      const parent = windows.windowOf('settings');
      if (parent === undefined) return null;
      const picked = await dialog.showOpenDialog(parent, { properties: ['openDirectory', 'dontAddToRecent'] });
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
    },
    writeClipboard: (text) => {
      clipboard.writeText(text).catch((error: unknown) => {
        log(`[companion] copy failed: ${error instanceof Error ? error.name : 'unknown'}`);
      });
    },
    lastEventAt: () => events.lastEventAt(),
    claudeCode: () => events.claudeCode(),
    connectionFile,
    devChanged: deps.devChanged,
    withdrawn: (handoffId) => {
      chat.handoff({ state: 'withdrawn', handoffId });
    },
    push: (view) => {
      sendEvent((role) => windows.windowOf(role)?.webContents, 'settings', CHANNEL.devStatus, view);
    },
    hasWindow: () => windows.windowOf('settings') !== undefined,
    now: wallNow,
    clock,
  });
  devSettings = section;
  if (deps.ipc !== undefined) section.register(deps.ipc);

  return {
    gitCi,
    lastAgent: () => events.lastAgent(),
    changed: () => {
      section.changed();
    },
    notice: (notice) => {
      if (!closed) notices.notice(notice);
    },
    liveTokens: () =>
      [companion.config()?.token, companion.pluginConfig()?.token].filter((token) => token !== undefined),
    close() {
      closed = true;
      events.close();
      section.dispose();
      void perfDev?.dispose();
      // The watcher's timer and any running git / gh child end here (the runner kills its children).
      gitCi?.close();
      // The quit waits for the listener (and any MCP call already past its body read) before `beforeQuit` closes the
      // DB, so a `get_handoff` in flight never meets a closed DB; bounded, so a hung close cannot hold the quit. The
      // companion's close removes the connection file as soon as the listener stops accepting, before it waits for
      // in-flight handlers (its pid checked), so this bound never cuts the removal off. A perf CI pick still
      // running (its git / gh children were just killed) is waited for in the same bound.
      return settledWithin(Promise.all([companion.close(), perfCi]), LOCAL_SERVER_CLOSE_MAX_MS).then((result) => {
        if (result === 'timed-out') log('[companion] close timed out');
      });
    },
  };
}
