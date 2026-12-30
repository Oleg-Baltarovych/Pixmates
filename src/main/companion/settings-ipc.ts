// The settings window's «Dev companion» channels in main (plan M4-16; the page is M4-19). The router has already
// checked that the sender is the settings window's page and parsed the payload against `shared/ipc.ts`.
// - The dev token never crosses IPC (ADR 018 §5): the view's snippets are built with `TOKEN_MASK`; `dev:copy` builds
//   the real snippet from the listener's live config (`CompanionServer.config`) and writes it to the clipboard here.
//   `copyAgain`: the config epoch (token replaced / rotated, «new port») moved past the one at the last copy of an
//   enabled feature's snippet.
// - Writes act through the existing lifecycles: `dev:set` stores the features, then `CompanionServer.sync()` (start /
//   stop / re-route the listener) and `GitCi.sync()` (start / stop the watcher), and tells the chat (`devChanged`: the
//   disclosure names the dev data while any feature is on).
// - Repo pick (M4-13/14 security review): `dev:pick-repo` opens the folder dialog in main (`pickFolder`, parented to the
//   settings window) and resolves the slug without storing it (`GitCi.resolveRepo`); the page shows the slug; only
//   `dev:confirm-repo` stores the pick main holds (`GitCi.confirmRepo`). The page never sends a path or a slug.
// - `dev:status` (main → settings): the same view, pushed by `changed()` only while the settings window exists, only
//   when it differs from the last view the page got, at most once per `DEV_STATUS_PUSH_GAP_MS` (a burst of hook events
//   arms one trailing timer; nothing runs while nothing changes).
// - Claude Code (plan M4b Design (c)): `claudeCode` = the connection file's writer state, whether the listener is on
//   `DEV_PLUGIN_PORT`, and the last event's `via` / `both`. `dev:check-connection` re-reads the file against the
//   published plugin config (`connection-file.ts` `check`); its finding (`missing` / `mismatch` / …) shows until the
//   published config or the writer state moves, then the writer state shows again. `dev:copy` also writes the two
//   plugin commands (constants, no token; whether or not anything listens).
// Rate gates: `dev:get` `IPC_READ_RATE` (its git probe reused for `DEV_PROBE_CACHE_MS`); writes (set, copy, rotate, new port, confirm, clear, withdraw)
// `SETTINGS_WRITE_RATE`; `dev:pick-repo` / `dev:check-gh` (they run git / gh) one `DEV_PROBE_RATE` budget;
// `dev:check-connection` (a file read) its own `DEV_PROBE_RATE` budget.
import { IPC_READ_RATE, SETTINGS_WRITE_RATE } from '../../content/ai.ts';
import { DEV_PLUGIN_PORT, DEV_PROBE_CACHE_MS, DEV_PROBE_RATE, DEV_STATUS_PUSH_GAP_MS } from '../../content/dev.ts';
import { CLAUDE_CODE_COMMANDS } from '../../shared/claude-code.ts';
import { devSnippets, TOKEN_MASK } from '../../shared/dev-config.ts';
import { CHANNEL, type DevView, type ResponseOf } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';
import type { HandoffStore } from '../storage/db.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { SettingsStore } from '../storage/settings.ts';
import type { ConnectionCheck, ConnectionFile, ConnectionFileState, PluginConfig } from './connection-file.ts';
import type { ViaStatus } from './dev-events.ts';
import type { GitCi, GitProbe } from './git-ci.ts';
import type { CompanionServer } from './lifecycle.ts';
import { clearStoredRepo } from './repo-pick.ts';
import { type Schedule, timerSchedule } from './schedule.ts';

/** What the settings may do with the watcher. */
export type DevGitCi = Pick<
  GitCi,
  'sync' | 'status' | 'checkGh' | 'probe' | 'resolveRepo' | 'confirmRepo' | 'clearRepo'
>;

export interface DevSettingsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** Only whether a token can be made: never the token. */
  readonly secrets: Pick<SecretsStore, 'devTokenState'>;
  readonly companion: Pick<
    CompanionServer,
    'status' | 'sync' | 'newPort' | 'rotateToken' | 'config' | 'configEpoch' | 'pluginConfig'
  >;
  /** The Claude Code connection file: its writer state and the re-read check. */
  readonly connectionFile: Pick<ConnectionFile, 'state' | 'check'>;
  /** The watcher; undefined when its runner could not be built (the feature stays off). */
  readonly gitCi: () => DevGitCi | undefined;
  readonly handoffs: Pick<HandoffStore, 'listForSettings' | 'withdraw'>;
  /** The folder dialog parented to the settings window; null when cancelled (or no settings window). */
  readonly pickFolder: () => Promise<string | null>;
  /** Electron `clipboard.writeText`. */
  readonly writeClipboard: (text: string) => void;
  /** The last hook / MCP event, wall ms; null when none came since launch. */
  readonly lastEventAt: () => number | null;
  /** The last event's credential and «both» (`dev-events.ts`). */
  readonly claudeCode: () => ViaStatus;
  /** The dev features changed: the chat's state (the disclosure's dev line). */
  readonly devChanged: () => void;
  /** A ready handoff was withdrawn: the chat's card (`chat:handoff withdrawn`). */
  readonly withdrawn: (handoffId: number) => void;
  /** `dev:status` to the settings window (`sendEvent`). */
  readonly push: (view: DevView) => void;
  /** The settings window exists (pushes go nowhere otherwise). */
  readonly hasWindow: () => boolean;
  /** Wall clock (ms): the handoff list's expiry. */
  readonly now: () => number;
  /** Monotonic clock (ms): rate gates and the push gap. */
  readonly clock: () => number;
  readonly schedule?: Schedule;
}

export interface DevSettings {
  register(ipc: IpcRouter): void;
  /** Something the view shows may have changed (hook / MCP event, watcher poll, queue): push it if it did. */
  changed(): void;
  /** At quit: the trailing push cancelled; later calls do nothing. */
  dispose(): void;
}

export function createDevSettings(deps: DevSettingsDeps): DevSettings {
  const { settings, companion, handoffs } = deps;
  const schedule = deps.schedule ?? timerSchedule;
  /** The config epoch each manual snippet was last copied at (0 = the launch's config, never copied). */
  const copiedAt: Record<'hooks' | 'mcp-add', number> = { hooks: 0, 'mcp-add': 0 };
  /** The last `dev:check-connection` finding, valid while the published config and the writer state it saw hold. */
  let checked: {
    readonly file: ConnectionCheck;
    readonly config: PluginConfig | null;
    readonly state: ConnectionFileState;
  } | null = null;
  const fileView = (): ConnectionCheck => {
    const state = deps.connectionFile.state();
    if (checked !== null && checked.config === companion.pluginConfig() && checked.state === state) return checked.file;
    checked = null;
    return state;
  };
  /** The last probe of the stored repo (`dev:get` while CI is on): its branch, or its issue. */
  let lastProbe: { readonly path: string; readonly at: number; readonly probe: GitProbe } | null = null;
  /** The probe running now: concurrent `dev:get` calls wait for it instead of starting their own (M4-24). */
  let probing: { readonly path: string; readonly done: Promise<void> } | null = null;
  /** Drops the last probe and any probe in flight (its result is not kept). */
  const forgetProbe = (): void => {
    lastProbe = null;
    probing = null;
  };
  let picking = false;
  let disposed = false;
  let lastSent: string | undefined;
  let lastPushAt = Number.NEGATIVE_INFINITY;
  let cancelPush: (() => void) | null = null;

  const view = (): DevView => {
    const { dev } = settings.get();
    const watcher = deps.gitCi()?.status();
    const config = companion.config();
    const status = companion.status();
    const epoch = companion.configEpoch();
    const probe = dev.repo !== null && lastProbe?.path === dev.repo.path ? lastProbe.probe : null;
    const branch = probe?.kind === 'ok' && probe.branch !== null ? probe.branch : undefined;
    return {
      hooks: dev.hooks,
      mcp: dev.mcp,
      ci: dev.ci,
      notices: dev.notices,
      server: status,
      token: deps.secrets.devTokenState(),
      gh: watcher?.gh ?? 'unknown',
      watching: watcher?.watching ?? false,
      repo:
        dev.repo === null
          ? null
          : { path: dev.repo.path, slug: dev.repo.slug, ...(branch === undefined ? {} : { branch }) },
      issue: probe?.kind === 'error' ? probe.code : (watcher?.issue ?? null),
      lastEventAt: deps.lastEventAt(),
      snippets: config === null ? { kind: 'no-token' } : devSnippets(config.port, TOKEN_MASK),
      copyAgain: (dev.hooks && epoch > copiedAt.hooks) || (dev.mcp && epoch > copiedAt['mcp-add']),
      handoffs: handoffs
        .listForSettings(deps.now())
        .filter((item) => item.status === 'ready')
        .map(({ id, title, createdAt, tainted }) => ({ id, title, createdAt, tainted })),
      claudeCode: {
        file: fileView(),
        mcpPort: status.kind === 'listening' && status.port !== DEV_PLUGIN_PORT ? 'other' : 'default',
        ...deps.claudeCode(),
      },
    };
  };

  /** The view as an invoke's answer, recorded as the page's latest: a later push repeats nothing it already has. */
  const answer = (): DevView => {
    const current = view();
    lastSent = JSON.stringify(current);
    return current;
  };

  const pushNow = (): void => {
    if (disposed || !deps.hasWindow()) return;
    const current = view();
    const json = JSON.stringify(current);
    if (json === lastSent) return;
    lastSent = json;
    lastPushAt = deps.clock();
    deps.push(current);
  };

  const changed = (): void => {
    if (disposed) return;
    if (!deps.hasWindow()) {
      // A settings window opened later pulls `dev:get` first.
      lastSent = undefined;
      return;
    }
    if (cancelPush !== null) return;
    const wait = lastPushAt + DEV_STATUS_PUSH_GAP_MS - deps.clock();
    if (wait <= 0) {
      pushNow();
      return;
    }
    cancelPush = schedule(() => {
      cancelPush = null;
      pushNow();
    }, wait);
  };

  /**
   * The stored repo's branch / issue now, only while CI is on (`get_dev_status`'s rule: no git otherwise); the last
   * probe of the same repo is reused for `DEV_PROBE_CACHE_MS` (M4-24: `dev:get` runs no git per call).
   */
  const refreshProbe = async (): Promise<void> => {
    const { dev } = settings.get();
    const ci = deps.gitCi();
    if (!dev.ci || dev.repo === null || ci === undefined) {
      forgetProbe();
      return;
    }
    const path = dev.repo.path;
    if (lastProbe?.path === path && deps.clock() - lastProbe.at < DEV_PROBE_CACHE_MS) return;
    if (probing?.path === path) return probing.done;
    const at = deps.clock();
    const run = {
      path,
      done: ci.probe().then(
        (probe) => {
          if (probing === run) lastProbe = { path, at, probe };
        },
        () => undefined,
      ),
    };
    probing = run;
    try {
      await run.done;
    } finally {
      if (probing === run) probing = null;
    }
  };

  const register = (ipc: IpcRouter): void => {
    const reads = { rate: rateOf(IPC_READ_RATE, deps.clock) };
    const writes = { rate: rateOf(SETTINGS_WRITE_RATE, deps.clock) };
    const probes = { rate: rateOf(DEV_PROBE_RATE, deps.clock) };
    const fileChecks = { rate: rateOf(DEV_PROBE_RATE, deps.clock) };

    ipc.handle(
      CHANNEL.devGet,
      async () => {
        await refreshProbe();
        return answer();
      },
      reads,
    );
    ipc.handle(
      CHANNEL.devSet,
      async (change) => {
        const { dev } = settings.get();
        settings.set({
          dev: {
            ...dev,
            hooks: change.hooks ?? dev.hooks,
            mcp: change.mcp ?? dev.mcp,
            ci: change.ci ?? dev.ci,
            notices: change.notices ?? dev.notices,
          },
        });
        await companion.sync();
        deps.gitCi()?.sync();
        if (!settings.get().dev.ci) forgetProbe();
        deps.devChanged();
        return answer();
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devCopy,
      ({ snippet }): ResponseOf<'dev:copy'> => {
        if (snippet === 'plugin-marketplace' || snippet === 'plugin-install') {
          deps.writeClipboard(
            snippet === 'plugin-marketplace' ? CLAUDE_CODE_COMMANDS.marketplace : CLAUDE_CODE_COMMANDS.install,
          );
          return { ok: true };
        }
        const config = companion.config();
        if (config === null) return { ok: false, code: 'not-listening' };
        const real = devSnippets(config.port, config.token);
        if (real.kind !== 'ready') return { ok: false, code: 'not-listening' };
        deps.writeClipboard(snippet === 'hooks' ? real.hooks : real.mcpAdd);
        copiedAt[snippet] = companion.configEpoch();
        changed();
        return { ok: true };
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devRotateToken,
      async (): Promise<ResponseOf<'dev:rotate-token'>> => {
        const rotated = await companion.rotateToken();
        return rotated.ok ? { ok: true, view: answer() } : rotated;
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devNewPort,
      async () => {
        await companion.newPort();
        return answer();
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devPickRepo,
      async (): Promise<ResponseOf<'dev:pick-repo'>> => {
        if (picking) return { ok: false, code: 'busy' };
        picking = true;
        try {
          const folder = await deps.pickFolder();
          if (folder === null) return { ok: false, code: 'cancelled' };
          const ci = deps.gitCi();
          if (ci === undefined) return { ok: false, code: 'failed' };
          const resolved = await ci.resolveRepo(folder);
          return resolved.ok ? { ok: true, repo: { path: resolved.repo.path, slug: resolved.repo.slug } } : resolved;
        } finally {
          picking = false;
        }
      },
      probes,
    );
    ipc.handle(
      CHANNEL.devConfirmRepo,
      (): ResponseOf<'dev:confirm-repo'> => {
        const ci = deps.gitCi();
        if (ci === undefined) return { ok: false, code: 'no-pending' };
        const confirmed = ci.confirmRepo();
        if (!confirmed.ok) return confirmed;
        forgetProbe();
        return { ok: true, view: answer() };
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devClearRepo,
      () => {
        const ci = deps.gitCi();
        if (ci === undefined) clearStoredRepo(settings);
        else ci.clearRepo();
        forgetProbe();
        return answer();
      },
      writes,
    );
    ipc.handle(
      CHANNEL.devCheckGh,
      async () => {
        await deps.gitCi()?.checkGh();
        return answer();
      },
      probes,
    );
    ipc.handle(
      CHANNEL.devCheckConnection,
      async () => {
        // A config published while the check ran no longer matches `checked.config`: the writer state shows instead.
        const config = companion.pluginConfig();
        const file = await deps.connectionFile.check(config);
        checked = { file, config, state: deps.connectionFile.state() };
        return answer();
      },
      fileChecks,
    );
    ipc.handle(
      CHANNEL.handoffWithdraw,
      ({ id }) => {
        const withdrawn = handoffs.withdraw(id);
        if (withdrawn) {
          deps.withdrawn(id);
          changed();
        }
        return { withdrawn };
      },
      writes,
    );
  };

  return {
    register,
    changed,
    dispose() {
      disposed = true;
      cancelPush?.();
      cancelPush = null;
    },
  };
}
