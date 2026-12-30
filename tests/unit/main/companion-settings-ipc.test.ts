// M4-16 [security]: the settings' «Dev companion» channels in main (`companion/settings-ipc.ts`), driven through the
// real `IpcRouter` with a fake `ipcMain`: wrong senders and malformed payloads never reach a handler; the rate gates
// answer `rate-limited`; the token never crosses IPC (masked snippets in every answer, the real snippet only on the
// clipboard); the repo is stored only by `dev:confirm-repo` after main's own dialog + resolve; `dev:status` is pushed
// only on a change, only to a live settings window, coalesced.
import { describe, expect, it, vi } from 'vitest';
import { IPC_READ_RATE, SETTINGS_WRITE_RATE } from '../../../src/content/ai.ts';
import {
  DEV_PLUGIN_PORT,
  DEV_PROBE_CACHE_MS,
  DEV_PROBE_RATE,
  DEV_STATUS_PUSH_GAP_MS,
} from '../../../src/content/dev.ts';
import type {
  ConnectionCheck,
  ConnectionFileState,
  PluginConfig,
} from '../../../src/main/companion/connection-file.ts';
import type { ViaStatus } from '../../../src/main/companion/dev-events.ts';
import type { GitCiStatus, GitProbe } from '../../../src/main/companion/git-ci.ts';
import type { RepoConfirm, RepoPick } from '../../../src/main/companion/repo-pick.ts';
import { gitBranchOf } from '../../../src/main/companion/exec.ts';
import type { CompanionStatus, RotateResult } from '../../../src/main/companion/lifecycle.ts';
import { createDevSettings, type DevGitCi, type DevSettingsDeps } from '../../../src/main/companion/settings-ipc.ts';
import { IpcRouter, type IpcMainLike, type SenderRegistry } from '../../../src/main/ipc/handle.ts';
import type { HandoffListItem } from '../../../src/main/storage/db.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { CLAUDE_CODE_COMMANDS } from '../../../src/shared/claude-code.ts';
import { TOKEN_MASK } from '../../../src/shared/dev-config.ts';
import { CHANNEL, IPC, type DevView } from '../../../src/shared/ipc.ts';
import { WINDOW_ROLES, type WindowRole } from '../../../src/shared/windows.ts';

/** A token-shaped value (entropy 0, as in the other dev tests). */
const TOKEN = 'a'.repeat(43);
const PORT = 43_117;
const REPO_PATH = 'C:\\src\\pixmates';
const SLUG = 'octo/pixmates';

const URL_OF = (role: WindowRole): string => `app://renderer/${role}/index.html`;
const ID_OF: Record<WindowRole, number> = { stage: 1, chat: 2, settings: 3, menu: 4 };
const registry: SenderRegistry = {
  roleOf: (id) => WINDOW_ROLES.find((role) => ID_OF[role] === id),
  expectedUrl: URL_OF,
};

type Listener = (event: unknown, payload: unknown) => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Listener>();
  const ipcMain = {
    handle: (channel: string, listener: Listener) => handlers.set(channel, listener),
    on: (channel: string, listener: Listener) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
    removeAllListeners: (channel: string) => handlers.delete(channel),
  };
  const call = (channel: string, payload: unknown, role: WindowRole = 'settings', frameUrl = URL_OF(role)) => {
    const listener = handlers.get(channel);
    if (!listener) throw new Error(`${channel} is not registered`);
    return listener({ sender: { id: ID_OF[role] }, senderFrame: { url: frameUrl, parent: null } }, payload);
  };
  // The fake implements only what IpcRouter calls; Electron's IpcMain overloads and event types are much wider.
  return { ipcMain: ipcMain as unknown as IpcMainLike, handlers, call };
}

/** A watcher fake: resolve holds the pick, confirm stores only that held pick (the real rules: git-ci tests). */
function fakeGitCi(settings: { get(): Settings; set(change: Partial<Settings>): void }) {
  let pending: { path: string; slug: string } | null = null;
  const status: { value: GitCiStatus } = { value: { watching: false, gh: 'unknown', issue: null } };
  const probe: { value: GitProbe } = { value: { kind: 'ok', branch: null, dirty: 0 } };
  const resolveAnswer: { value: RepoPick | null } = { value: null };
  const ci = {
    sync: vi.fn(),
    status: () => status.value,
    checkGh: vi.fn(() => {
      status.value = { ...status.value, gh: 'ok' };
      return Promise.resolve(status.value.gh);
    }),
    probe: vi.fn(() => Promise.resolve(probe.value)),
    resolveRepo: vi.fn((path: string): Promise<RepoPick> => {
      const answer = resolveAnswer.value ?? { ok: true, repo: { path, slug: SLUG } };
      pending = answer.ok ? answer.repo : null;
      return Promise.resolve(answer);
    }),
    confirmRepo: vi.fn((): RepoConfirm => {
      const held = pending;
      pending = null;
      if (held === null) return { ok: false, code: 'no-pending' };
      settings.set({ dev: { ...settings.get().dev, repo: held } });
      return { ok: true, repo: held };
    }),
    clearRepo: vi.fn(() => {
      pending = null;
      settings.set({ dev: { ...settings.get().dev, repo: null } });
    }),
  } satisfies DevGitCi;
  return { ci, status, probe, resolveAnswer };
}

function rig(dev: Partial<Settings['dev']> = {}, over: Partial<DevSettingsDeps> = {}) {
  let stored: Settings = { ...DEFAULT_SETTINGS, dev: { ...DEFAULT_SETTINGS.dev, ...dev } };
  const settings = {
    get: () => stored,
    set: (change: Partial<Settings>) => {
      stored = { ...stored, ...change };
    },
  };
  let server: CompanionStatus = { kind: 'listening', port: PORT };
  let epoch = 0;
  let token = TOKEN;
  const companion = {
    status: () => server,
    sync: vi.fn(() => {
      const { hooks, mcp } = stored.dev;
      server = hooks || mcp ? { kind: 'listening', port: PORT } : { kind: 'off' };
      return Promise.resolve(server);
    }),
    newPort: vi.fn(() => {
      epoch += 1;
      token = 'b'.repeat(43);
      return Promise.resolve(server);
    }),
    rotateToken: vi.fn((): Promise<RotateResult> => {
      epoch += 1;
      token = 'c'.repeat(43);
      return Promise.resolve({ ok: true });
    }),
    config: () => (server.kind === 'listening' ? { port: server.port, token } : null),
    configEpoch: () => epoch,
    pluginConfig: (): PluginConfig | null => plugin,
  };
  /** The published plugin config (the lifecycle hands out the same object until it changes). */
  let plugin: PluginConfig | null = { port: PORT, token: 'p'.repeat(43), hooks: true, mcp: true };
  let fileState: ConnectionFileState = 'written';
  let checkAnswer: ConnectionCheck = 'written';
  const connectionFile = {
    state: () => fileState,
    check: vi.fn<(expected: PluginConfig | null) => Promise<ConnectionCheck>>(() => Promise.resolve(checkAnswer)),
  };
  let via: ViaStatus = { last: null, both: false };
  const git = fakeGitCi(settings);
  const queue: HandoffListItem[] = [
    { id: 1, title: 'Fix the date test', createdAt: 1_000, tainted: true, status: 'ready' },
    { id: 2, title: 'Old one', createdAt: 900, tainted: false, status: 'taken' },
  ];
  const handoffs = {
    listForSettings: () => queue,
    withdraw: vi.fn((id: number) => {
      const row = queue.find((item) => item.id === id && item.status === 'ready');
      if (row === undefined) return false;
      queue.splice(queue.indexOf(row), 1, { ...row, status: 'withdrawn' });
      return true;
    }),
  };
  const clipboard: string[] = [];
  const pushed: DevView[] = [];
  const withdrawn: number[] = [];
  const devChanged = vi.fn();
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  let ms = 0;
  let lastEventAt: number | null = null;
  let hasWindow = true;
  let folder: string | null = REPO_PATH;
  const deps: DevSettingsDeps = {
    settings,
    secrets: { devTokenState: () => 'available' },
    companion,
    gitCi: () => git.ci,
    handoffs,
    pickFolder: () => Promise.resolve(folder),
    writeClipboard: (text) => clipboard.push(text),
    lastEventAt: () => lastEventAt,
    claudeCode: () => via,
    connectionFile,
    devChanged,
    withdrawn: (id) => withdrawn.push(id),
    push: (view) => pushed.push(view),
    hasWindow: () => hasWindow,
    now: () => 2_000,
    clock: () => ms,
    schedule: (run, delay) => {
      const timer = { run, ms: delay, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    ...over,
  };
  const section = createDevSettings(deps);
  const fake = fakeIpcMain();
  section.register(new IpcRouter(fake.ipcMain, registry));
  const data = async (channel: string, payload: unknown = {}): Promise<unknown> => {
    const answer = (await fake.call(channel, payload)) as { ok: boolean; data?: unknown; code?: string };
    if (!answer.ok) throw new Error(`${channel}: ${String(answer.code)}`);
    return answer.data;
  };
  return {
    ...fake,
    data,
    section,
    settings,
    companion,
    git,
    handoffs,
    clipboard,
    pushed,
    withdrawn,
    devChanged,
    timers,
    advance: (by: number) => {
      ms += by;
    },
    setEvent: (at: number) => {
      lastEventAt = at;
    },
    setWindow: (value: boolean) => {
      hasWindow = value;
    },
    setFolder: (value: string | null) => {
      folder = value;
    },
    setServer: (value: CompanionStatus) => {
      server = value;
    },
    connectionFile,
    setPlugin: (value: PluginConfig | null) => {
      plugin = value;
    },
    setFileState: (value: ConnectionFileState) => {
      fileState = value;
    },
    setCheck: (value: ConnectionCheck) => {
      checkAnswer = value;
    },
    setVia: (value: ViaStatus) => {
      via = value;
    },
  };
}

const DEV_CHANNELS = Object.keys(IPC).filter((name) => name.startsWith('dev:') || name.startsWith('handoff:'));
const SAMPLES: Record<string, unknown> = {
  [CHANNEL.devGet]: {},
  [CHANNEL.devSet]: { hooks: true },
  [CHANNEL.devCopy]: { snippet: 'hooks' },
  [CHANNEL.devRotateToken]: {},
  [CHANNEL.devNewPort]: {},
  [CHANNEL.devPickRepo]: {},
  [CHANNEL.devConfirmRepo]: {},
  [CHANNEL.devClearRepo]: {},
  [CHANNEL.devCheckGh]: {},
  [CHANNEL.devCheckConnection]: {},
  [CHANNEL.handoffWithdraw]: { id: 1 },
};

describe('registration and senders [security]', () => {
  it('registers every renderer → main dev channel, nothing else', () => {
    const { handlers } = rig();
    const expected = DEV_CHANNELS.filter((name) => IPC[name as keyof typeof IPC].kind !== 'event');
    expect([...handlers.keys()].sort()).toEqual(expected.sort());
    expect(Object.keys(SAMPLES).sort()).toEqual(expected.sort());
  });

  it.each(Object.entries(SAMPLES))(
    '%s: refused from the chat, stage and menu windows and a foreign page; nothing acts',
    async (channel, payload) => {
      const r = rig({ hooks: true, mcp: true });
      for (const role of ['chat', 'stage', 'menu'] as const) {
        expect(await r.call(channel, payload, role), role).toEqual({ ok: false, code: 'forbidden' });
      }
      expect(await r.call(channel, payload, 'settings', 'https://evil.example/')).toEqual({
        ok: false,
        code: 'forbidden',
      });
      expect(r.clipboard).toEqual([]);
      expect(r.companion.sync).not.toHaveBeenCalled();
      expect(r.companion.rotateToken).not.toHaveBeenCalled();
      expect(r.git.ci.resolveRepo).not.toHaveBeenCalled();
      expect(r.handoffs.withdraw).not.toHaveBeenCalled();
      expect(r.connectionFile.check).not.toHaveBeenCalled();
    },
  );
});

describe('the token never crosses IPC [security]', () => {
  it('dev:get shows masked snippets; no answer of any channel holds the token', async () => {
    const r = rig({ hooks: true, mcp: true });
    const view = (await r.data(CHANNEL.devGet)) as DevView;
    expect(view.snippets.kind).toBe('ready');
    if (view.snippets.kind !== 'ready') return;
    expect(view.snippets.hooks).toContain(`Bearer ${TOKEN_MASK}`);
    expect(view.snippets.mcpAdd).toContain(`Bearer ${TOKEN_MASK}`);
    const answers: unknown[] = [];
    for (const [channel, payload] of Object.entries(SAMPLES)) answers.push(await r.call(channel, payload));
    const text = JSON.stringify(answers);
    for (const token of ['a', 'b', 'c'].map((c) => c.repeat(43))) expect(text).not.toContain(token);
  });

  it('dev:copy writes the real snippet to the clipboard and answers only ok', async () => {
    const r = rig({ hooks: true, mcp: true });
    expect(await r.data(CHANNEL.devCopy, { snippet: 'mcp-add' })).toEqual({ ok: true });
    expect(await r.data(CHANNEL.devCopy, { snippet: 'hooks' })).toEqual({ ok: true });
    expect(r.clipboard).toHaveLength(2);
    expect(r.clipboard[0]).toBe(
      `claude mcp add --transport http pixmates http://127.0.0.1:${String(PORT)}/mcp --scope user ` +
        `--header "Authorization: Bearer ${TOKEN}"`,
    );
    expect(r.clipboard[1]).toContain(`"Authorization": "Bearer ${TOKEN}"`);
    expect(r.clipboard[1]).toContain(`http://127.0.0.1:${String(PORT)}/hook/stop`);
  });

  it('dev:copy while nothing listens copies nothing', async () => {
    const r = rig();
    r.setServer({ kind: 'port-busy' });
    expect(await r.data(CHANNEL.devCopy, { snippet: 'hooks' })).toEqual({ ok: false, code: 'not-listening' });
    expect(r.clipboard).toEqual([]);
    expect(((await r.data(CHANNEL.devGet)) as DevView).snippets).toEqual({ kind: 'no-token' });
  });
});

describe('copy the configs again', () => {
  it('copyAgain after a rotation or a new port until each enabled feature’s snippet is copied', async () => {
    const r = rig({ hooks: true, mcp: true });
    expect(((await r.data(CHANNEL.devGet)) as DevView).copyAgain).toBe(false);
    expect(await r.data(CHANNEL.devRotateToken)).toMatchObject({ ok: true, view: { copyAgain: true } });
    await r.data(CHANNEL.devCopy, { snippet: 'hooks' });
    expect(((await r.data(CHANNEL.devGet)) as DevView).copyAgain).toBe(true);
    await r.data(CHANNEL.devCopy, { snippet: 'mcp-add' });
    expect(((await r.data(CHANNEL.devGet)) as DevView).copyAgain).toBe(false);
    expect(await r.data(CHANNEL.devNewPort)).toMatchObject({ copyAgain: true });
    // MCP off: only the hooks snippet matters.
    await r.data(CHANNEL.devSet, { mcp: false });
    await r.data(CHANNEL.devCopy, { snippet: 'hooks' });
    expect(((await r.data(CHANNEL.devGet)) as DevView).copyAgain).toBe(false);
  });
});

describe('features', () => {
  it('dev:set stores the change, syncs the listener and the watcher, tells the chat and answers the view', async () => {
    const r = rig();
    const view = (await r.data(CHANNEL.devSet, { mcp: true, ci: true })) as DevView;
    expect(r.settings.get().dev).toMatchObject({ hooks: false, mcp: true, ci: true, notices: false });
    expect(r.companion.sync).toHaveBeenCalledOnce();
    expect(r.git.ci.sync).toHaveBeenCalledOnce();
    expect(r.devChanged).toHaveBeenCalledOnce();
    expect(view).toMatchObject({ mcp: true, ci: true, server: { kind: 'listening', port: PORT } });
    await r.data(CHANNEL.devSet, { mcp: false });
    expect(r.companion.status()).toEqual({ kind: 'off' });
  });

  it('dev:set refuses an empty change and a port / repo field before acting', async () => {
    const r = rig();
    for (const bad of [{}, { port: 1 }, { repo: null }, { hooks: 1 }]) {
      expect(await r.call(CHANNEL.devSet, bad)).toEqual({ ok: false, code: 'invalid' });
    }
    expect(r.companion.sync).not.toHaveBeenCalled();
  });

  it('dev:get probes the repo only while CI is on and shows its branch or issue', async () => {
    const r = rig({ repo: { path: REPO_PATH, slug: SLUG } });
    expect(((await r.data(CHANNEL.devGet)) as DevView).repo).toEqual({ path: REPO_PATH, slug: SLUG });
    expect(r.git.ci.probe).not.toHaveBeenCalled();
    await r.data(CHANNEL.devSet, { ci: true });
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('feat/m4'), dirty: 3 };
    expect(((await r.data(CHANNEL.devGet)) as DevView).repo).toEqual({
      path: REPO_PATH,
      slug: SLUG,
      branch: 'feat/m4',
    });
    r.git.probe.value = { kind: 'error', code: 'unsupported-repo' };
    r.advance(DEV_PROBE_CACHE_MS);
    expect(await r.data(CHANNEL.devGet)).toMatchObject({ issue: 'unsupported-repo', repo: { path: REPO_PATH } });
  });

  it('dev:get reuses the last probe for DEV_PROBE_CACHE_MS: one git probe per window, not per call (M4-24)', async () => {
    const r = rig({ ci: true, repo: { path: REPO_PATH, slug: SLUG } });
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('feat/m4'), dirty: 0 };
    for (let i = 0; i < 5; i++) await r.data(CHANNEL.devGet);
    expect(r.git.ci.probe).toHaveBeenCalledOnce();
    r.advance(DEV_PROBE_CACHE_MS - 1);
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('main'), dirty: 0 };
    expect(((await r.data(CHANNEL.devGet)) as DevView).repo?.branch).toBe('feat/m4');
    expect(r.git.ci.probe).toHaveBeenCalledOnce();
    r.advance(1);
    expect(((await r.data(CHANNEL.devGet)) as DevView).repo?.branch).toBe('main');
    expect(r.git.ci.probe).toHaveBeenCalledTimes(2);
    // Another repo is probed at once; CI off forgets the probe, so CI back on probes again.
    r.settings.set({ dev: { ...r.settings.get().dev, repo: { path: 'D:\\other', slug: SLUG } } });
    await r.data(CHANNEL.devGet);
    expect(r.git.ci.probe).toHaveBeenCalledTimes(3);
    await r.data(CHANNEL.devSet, { ci: false });
    await r.data(CHANNEL.devSet, { ci: true });
    await r.data(CHANNEL.devGet);
    expect(r.git.ci.probe).toHaveBeenCalledTimes(4);
  });

  it('concurrent dev:get calls share one in-flight probe (M4-24 re-review)', async () => {
    const r = rig({ ci: true, repo: { path: REPO_PATH, slug: SLUG } });
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('feat/m4'), dirty: 0 };
    const views = await Promise.all([1, 2, 3, 4].map(() => r.data(CHANNEL.devGet)));
    expect(r.git.ci.probe).toHaveBeenCalledOnce();
    for (const view of views) expect((view as DevView).repo?.branch).toBe('feat/m4');
  });

  it('a probe still in flight when CI goes off is not kept (M4-24 re-review)', async () => {
    const r = rig({ ci: true, repo: { path: REPO_PATH, slug: SLUG } });
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('feat/m4'), dirty: 0 };
    const get = r.data(CHANNEL.devGet);
    await r.data(CHANNEL.devSet, { ci: false });
    await get;
    await r.data(CHANNEL.devSet, { ci: true });
    r.git.probe.value = { kind: 'ok', branch: gitBranchOf('main'), dirty: 0 };
    expect(((await r.data(CHANNEL.devGet)) as DevView).repo?.branch).toBe('main');
    expect(r.git.ci.probe).toHaveBeenCalledTimes(2);
  });

  it('toggling CI through dev:set syncs the watcher each time and probes nothing itself (M4-24)', async () => {
    const r = rig({ repo: { path: REPO_PATH, slug: SLUG } });
    for (let i = 0; i < 4; i++) {
      await r.data(CHANNEL.devSet, { ci: true });
      await r.data(CHANNEL.devSet, { ci: false });
    }
    // The watcher itself spaces the polls on the same repo (companion-git-ci.test.ts § CI toggled off and on).
    expect(r.git.ci.sync).toHaveBeenCalledTimes(8);
    expect(r.git.ci.probe).not.toHaveBeenCalled();
    expect(r.git.ci.checkGh).not.toHaveBeenCalled();
  });

  it('dev:check-gh runs gh auth status and answers the view', async () => {
    const r = rig();
    expect(await r.data(CHANNEL.devCheckGh)).toMatchObject({ gh: 'ok' });
    expect(r.git.ci.checkGh).toHaveBeenCalledOnce();
  });

  it('rotate refusals pass the code on; no view', async () => {
    const r = rig({ hooks: true });
    r.companion.rotateToken.mockResolvedValueOnce({ ok: false, code: 'locked' });
    expect(await r.data(CHANNEL.devRotateToken)).toEqual({ ok: false, code: 'locked' });
  });

  it('only ready handoffs are listed, without bodies', async () => {
    const r = rig();
    expect(((await r.data(CHANNEL.devGet)) as DevView).handoffs).toEqual([
      { id: 1, title: 'Fix the date test', createdAt: 1_000, tainted: true },
    ]);
  });
});

describe('repo pick: main’s dialog, resolve, then the user’s confirmation [security]', () => {
  it('pick resolves the folder main’s dialog gave and stores nothing; confirm stores that pick', async () => {
    const r = rig({ ci: true });
    expect(await r.data(CHANNEL.devPickRepo)).toEqual({ ok: true, repo: { path: REPO_PATH, slug: SLUG } });
    expect(r.git.ci.resolveRepo).toHaveBeenCalledWith(REPO_PATH);
    expect(r.settings.get().dev.repo).toBeNull();
    expect(await r.data(CHANNEL.devConfirmRepo)).toMatchObject({
      ok: true,
      view: { repo: { path: REPO_PATH, slug: SLUG } },
    });
    expect(r.settings.get().dev.repo).toEqual({ path: REPO_PATH, slug: SLUG });
  });

  it('the page cannot name a folder or a slug, and cannot confirm without a pick', async () => {
    const r = rig({ ci: true });
    expect(await r.call(CHANNEL.devPickRepo, { path: 'C:\\evil' })).toEqual({ ok: false, code: 'invalid' });
    expect(await r.call(CHANNEL.devConfirmRepo, { path: 'C:\\evil', slug: 'evil/repo' })).toEqual({
      ok: false,
      code: 'invalid',
    });
    expect(await r.data(CHANNEL.devConfirmRepo)).toEqual({ ok: false, code: 'no-pending' });
    expect(r.git.ci.resolveRepo).not.toHaveBeenCalled();
    expect(r.settings.get().dev.repo).toBeNull();
  });

  it('a cancelled dialog resolves nothing; a refused folder passes its code on and leaves nothing to confirm', async () => {
    const r = rig({ ci: true });
    r.setFolder(null);
    expect(await r.data(CHANNEL.devPickRepo)).toEqual({ ok: false, code: 'cancelled' });
    expect(r.git.ci.resolveRepo).not.toHaveBeenCalled();
    r.setFolder(REPO_PATH);
    r.git.resolveAnswer.value = { ok: false, code: 'not-repo' };
    expect(await r.data(CHANNEL.devPickRepo)).toEqual({ ok: false, code: 'not-repo' });
    expect(await r.data(CHANNEL.devConfirmRepo)).toEqual({ ok: false, code: 'no-pending' });
  });

  it('a second pick while the dialog is open answers busy', async () => {
    let open: (path: string | null) => void = () => undefined;
    const r = rig({ ci: true }, { pickFolder: () => new Promise((resolve) => (open = resolve)) });
    const first = r.call(CHANNEL.devPickRepo, {});
    await Promise.resolve();
    expect(await r.call(CHANNEL.devPickRepo, {})).toEqual({ ok: true, data: { ok: false, code: 'busy' } });
    open(REPO_PATH);
    expect(await first).toEqual({ ok: true, data: { ok: true, repo: { path: REPO_PATH, slug: SLUG } } });
  });

  it('dev:clear-repo forgets the repo', async () => {
    const r = rig({ ci: true, repo: { path: REPO_PATH, slug: SLUG } });
    expect(await r.data(CHANNEL.devClearRepo)).toMatchObject({ repo: null });
    expect(r.git.ci.clearRepo).toHaveBeenCalledOnce();
  });

  it('dev:clear-repo with no watcher forgets the stored repo itself, other dev fields kept (clearStoredRepo)', async () => {
    const r = rig({ ci: true, hooks: true, repo: { path: REPO_PATH, slug: SLUG } }, { gitCi: () => undefined });
    expect(await r.data(CHANNEL.devClearRepo)).toMatchObject({ repo: null, ci: true, hooks: true });
    expect(r.settings.get().dev).toMatchObject({ repo: null, ci: true, hooks: true });
    expect(r.git.ci.clearRepo).not.toHaveBeenCalled();
  });
});

describe('handoff:withdraw', () => {
  it('withdraws a ready row and tells the chat; a row that is not ready changes nothing', async () => {
    const r = rig();
    expect(await r.data(CHANNEL.handoffWithdraw, { id: 1 })).toEqual({ withdrawn: true });
    expect(r.withdrawn).toEqual([1]);
    expect(await r.data(CHANNEL.handoffWithdraw, { id: 2 })).toEqual({ withdrawn: false });
    expect(r.withdrawn).toEqual([1]);
    expect(((await r.data(CHANNEL.devGet)) as DevView).handoffs).toEqual([]);
  });
});

describe('rate gates', () => {
  it.each([
    [CHANNEL.devGet, {}, IPC_READ_RATE.burst],
    [CHANNEL.devSet, { notices: true }, SETTINGS_WRITE_RATE.burst],
    [CHANNEL.devCheckGh, {}, DEV_PROBE_RATE.burst],
    [CHANNEL.devCheckConnection, {}, DEV_PROBE_RATE.burst],
  ] as const)('%s: past its burst → rate-limited', async (channel, payload, burst) => {
    const r = rig();
    for (let i = 0; i < burst; i++) expect(await r.call(channel, payload)).toMatchObject({ ok: true });
    expect(await r.call(channel, payload)).toEqual({ ok: false, code: 'rate-limited' });
  });

  it('pick and check-gh share one budget (each runs git / gh)', async () => {
    const r = rig({ ci: true });
    for (let i = 0; i < DEV_PROBE_RATE.burst; i++) await r.call(CHANNEL.devPickRepo, {});
    expect(await r.call(CHANNEL.devCheckGh, {})).toEqual({ ok: false, code: 'rate-limited' });
  });
});

// Plan M4b Design (c), criteria 7 / 8: the Claude Code status in the view and «Перевірити з'єднання».
describe('Claude Code connection (M4b)', () => {
  it('the view carries the file state, the port kind and the last via / both, codes only', async () => {
    const r = rig({ hooks: true, mcp: true });
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode).toEqual({
      file: 'written',
      mcpPort: 'other',
      last: null,
      both: false,
    });
    r.setServer({ kind: 'listening', port: DEV_PLUGIN_PORT });
    r.setFileState('failed');
    r.setVia({ last: { at: 1_500, via: 'manual' }, both: true });
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode).toEqual({
      file: 'failed',
      mcpPort: 'default',
      last: { at: 1_500, via: 'manual' },
      both: true,
    });
    // Nothing listens: no port to warn about.
    r.setServer({ kind: 'off' });
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode.mcpPort).toBe('default');
  });

  it('dev:check-connection checks the file against the live plugin config and answers the view', async () => {
    const r = rig({ hooks: true, mcp: true });
    r.setCheck('mismatch');
    const view = (await r.data(CHANNEL.devCheckConnection)) as DevView;
    expect(r.connectionFile.check).toHaveBeenCalledWith(r.companion.pluginConfig());
    expect(view.claudeCode.file).toBe('mismatch');
    // The answer holds no plugin token.
    expect(JSON.stringify(view)).not.toContain('p'.repeat(43));
  });

  it('the check result stays until the config or the file state moves, then the writer state shows again', async () => {
    const r = rig({ hooks: true, mcp: true });
    r.setCheck('missing');
    await r.data(CHANNEL.devCheckConnection);
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode.file).toBe('missing');
    r.setPlugin({ port: PORT, token: 'q'.repeat(43), hooks: true, mcp: true });
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode.file).toBe('written');
    await r.data(CHANNEL.devCheckConnection);
    r.setFileState('failed');
    expect(((await r.data(CHANNEL.devGet)) as DevView).claudeCode.file).toBe('failed');
  });

  it('dev:copy writes the plugin commands as they are, even while nothing listens; copyAgain unaffected', async () => {
    const r = rig();
    r.setServer({ kind: 'off' });
    expect(await r.data(CHANNEL.devCopy, { snippet: 'plugin-marketplace' })).toEqual({ ok: true });
    expect(await r.data(CHANNEL.devCopy, { snippet: 'plugin-install' })).toEqual({ ok: true });
    expect(r.clipboard).toEqual([CLAUDE_CODE_COMMANDS.marketplace, CLAUDE_CODE_COMMANDS.install]);
    expect(((await r.data(CHANNEL.devGet)) as DevView).copyAgain).toBe(false);
  });

  it('check-connection has its own probe budget (a pick does not use it up)', async () => {
    const r = rig({ ci: true });
    for (let i = 0; i < DEV_PROBE_RATE.burst; i++) await r.call(CHANNEL.devPickRepo, {});
    expect(await r.call(CHANNEL.devCheckConnection, {})).toMatchObject({ ok: true });
  });
});

describe('dev:status pushes', () => {
  it('nothing without a settings window; then one push per change, none when nothing changed', () => {
    const r = rig({ hooks: true });
    r.setWindow(false);
    r.section.changed();
    expect(r.pushed).toEqual([]);
    r.setWindow(true);
    r.section.changed();
    expect(r.pushed).toHaveLength(1);
    expect(IPC[CHANNEL.devStatus].payload.safeParse(r.pushed[0]).success).toBe(true);
    r.advance(DEV_STATUS_PUSH_GAP_MS);
    r.section.changed();
    expect(r.pushed).toHaveLength(1);
    expect(r.timers).toEqual([]);
  });

  it('a burst within the gap arms one trailing push with the latest view', () => {
    const r = rig({ hooks: true });
    r.setEvent(10);
    r.section.changed();
    r.setEvent(20);
    r.section.changed();
    r.setEvent(30);
    r.section.changed();
    expect(r.pushed.map((v) => v.lastEventAt)).toEqual([10]);
    expect(r.timers).toHaveLength(1);
    expect(r.timers[0]?.ms).toBe(DEV_STATUS_PUSH_GAP_MS);
    r.advance(DEV_STATUS_PUSH_GAP_MS);
    r.timers[0]?.run();
    expect(r.pushed.map((v) => v.lastEventAt)).toEqual([10, 30]);
  });

  it('an answer counts as sent: a change after it pushes only what differs', async () => {
    const r = rig({ hooks: true });
    await r.data(CHANNEL.devGet);
    r.section.changed();
    expect(r.pushed).toEqual([]);
  });

  it('dispose cancels the trailing push; later changes push nothing', () => {
    const r = rig({ hooks: true });
    r.setEvent(1);
    r.section.changed();
    r.setEvent(2);
    r.section.changed();
    r.section.dispose();
    expect(r.timers[0]?.cancelled).toBe(true);
    r.advance(DEV_STATUS_PUSH_GAP_MS);
    r.section.changed();
    expect(r.pushed).toHaveLength(1);
  });
});
