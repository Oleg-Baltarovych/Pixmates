// @vitest-environment jsdom
// The settings «Dev companion» section (plan M4-19, SPEC §7 / §9, ADR 018 / 019): the four switches send `dev:set` and
// show main's answer; the server status and its «New port»; the configs shown masked with «Copy» (main writes the
// clipboard: no token character ever reaches the page); «Change token» behind a confirmation; the repo pick shows the
// resolved slug and stores nothing until «Yes, watch»; every pick / confirm / watcher code has its message; `gh` hints;
// the handoff queue with «Withdraw» (confirmed); `dev:status` pushes update the section.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import enJson from '../../../src/i18n/locales/en.json' with { type: 'json' };
import ukJson from '../../../src/i18n/locales/uk.json' with { type: 'json' };
import { createTranslator, type MessageKey } from '../../../src/i18n/translator.ts';
import { COPY_FEEDBACK_MS } from '../../../src/renderer/shared/feedback.ts';
import { SettingsApp } from '../../../src/renderer/settings/SettingsApp.tsx';
import { formatWhen } from '../../../src/renderer/settings/format.ts';
import { createSettings } from '../../../src/renderer/settings/store.ts';
import { DEV_PLUGIN_PORT } from '../../../src/content/dev.ts';
import { CLAUDE_CODE_COMMANDS } from '../../../src/shared/claude-code.ts';
import { devSnippets, TOKEN_MASK } from '../../../src/shared/dev-config.ts';
import {
  DEV_PICK_CODES,
  DEV_WATCH_ISSUES,
  type DevSnippet,
  type IpcResult,
  type ResponseOf,
  type SettingsApi,
} from '../../../src/shared/ipc.ts';
import { createTranslators } from '../../../src/renderer/shared/locale.ts';

const t = createTranslator('uk');
const translators = createTranslators();
/** A fake dev token (base64url): only main's clipboard writer may ever hold it. */
const FAKE_TOKEN = 'FAKEdevTOKEN_settings-ui_0123456789abcdef';
const PORT = 47_321;

type DevView = ResponseOf<'dev:get'>;

const masked = devSnippets(PORT, TOKEN_MASK);
const real = devSnippets(PORT, FAKE_TOKEN);
if (masked.kind !== 'ready' || real.kind !== 'ready') throw new Error('snippets');
const realText: Record<DevSnippet, string> = {
  hooks: real.hooks,
  'mcp-add': real.mcpAdd,
  'plugin-marketplace': CLAUDE_CODE_COMMANDS.marketplace,
  'plugin-install': CLAUDE_CODE_COMMANDS.install,
};

const makeDev = (over: Partial<DevView> = {}): DevView => ({
  hooks: false,
  mcp: false,
  ci: false,
  notices: false,
  server: { kind: 'off' },
  token: 'available',
  gh: 'unknown',
  watching: false,
  repo: null,
  issue: null,
  lastEventAt: null,
  snippets: { kind: 'no-token' },
  copyAgain: false,
  handoffs: [],
  claudeCode: { file: 'off', mcpPort: 'default', last: null, both: false },
  ...over,
});

const listening = (over: Partial<DevView> = {}): DevView =>
  makeDev({
    hooks: true,
    mcp: true,
    server: { kind: 'listening', port: PORT },
    snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd: masked.mcpAdd },
    ...over,
  });

const ok = <T,>(data: T): Promise<IpcResult<T>> => Promise.resolve({ ok: true, data });

const REPO = { path: 'C:\\Users\\dev\\code\\pixmates', slug: 'octo-dev/pixmates' } as const;

/** A preload stand-in: the AI slice answers a plain view; the dev slice records calls and answers from `state`. */
function fakeApi(initial: DevView) {
  const state = {
    dev: initial,
    devFails: false,
    copyAnswer: { ok: true } as ResponseOf<'dev:copy'>,
    rotateAnswer: undefined as ResponseOf<'dev:rotate-token'> | undefined,
    pickAnswer: { ok: true, repo: REPO } as ResponseOf<'dev:pick-repo'>,
    confirmAnswer: undefined as ResponseOf<'dev:confirm-repo'> | undefined,
    withdrawAnswer: undefined as boolean | undefined,
    /** What `dev:check-connection` finds (main's re-read of the connection file). */
    checkFile: 'written' as DevView['claudeCode']['file'],
    /** Where `dev:new-port` ends: main answers a view whether or not the move worked. */
    movedTo: { kind: 'listening', port: PORT } as DevView['server'],
    /** What main's clipboard writer received (the page never sees it). */
    clipboard: [] as string[],
  };
  const calls: unknown[][] = [];
  const devListeners = new Set<(view: DevView) => void>();
  const api: SettingsApi = {
    getLocale: () => ok({ locale: 'uk' }),
    setLocale: (locale) => ok({ locale }),
    getAi: () =>
      ok({
        preset: null,
        model: null,
        baseUrl: null,
        dailyTokenBudget: 500_000,
        secrets: 'available',
        keysLocked: false,
        keyDestination: null,
        keySaved: { haiku: false, opus: false, 'openai-compatible': false },
      }),
    setAi: () => Promise.resolve({ ok: false, code: 'internal' }),
    setKey: () => Promise.resolve({ ok: false, code: 'internal' }),
    clearKey: () => Promise.resolve({ ok: false, code: 'internal' }),
    resetKeys: () => Promise.resolve({ ok: false, code: 'internal' }),
    testProvider: () => Promise.resolve({ ok: false, code: 'internal' }),
    usage: () => ok({ kind: 'unavailable' }),
    listMemory: () => ok({ facts: [] }),
    updateMemory: () => Promise.resolve({ ok: false, code: 'internal' }),
    deleteMemory: () => Promise.resolve({ ok: false, code: 'internal' }),
    clearMemory: () => Promise.resolve({ ok: false, code: 'internal' }),
    openLink: () => undefined,
    onShowSection: () => () => undefined,
    getDev: () => {
      calls.push(['getDev']);
      return state.devFails ? Promise.resolve({ ok: false, code: 'internal' }) : ok(state.dev);
    },
    setDev: (change) => {
      calls.push(['setDev', change]);
      const { dev } = state;
      state.dev = {
        ...dev,
        hooks: change.hooks ?? dev.hooks,
        mcp: change.mcp ?? dev.mcp,
        ci: change.ci ?? dev.ci,
        notices: change.notices ?? dev.notices,
      };
      return ok(state.dev);
    },
    copySnippet: (snippet: DevSnippet) => {
      calls.push(['copySnippet', snippet]);
      if (state.copyAnswer.ok) state.clipboard.push(realText[snippet]);
      return ok(state.copyAnswer);
    },
    rotateToken: () => {
      calls.push(['rotateToken']);
      state.dev = { ...state.dev, copyAgain: true };
      return ok(state.rotateAnswer ?? { ok: true, view: state.dev });
    },
    newPort: () => {
      calls.push(['newPort']);
      state.dev = listening({ server: state.movedTo, copyAgain: true });
      return ok(state.dev);
    },
    pickRepo: () => {
      calls.push(['pickRepo']);
      return ok(state.pickAnswer);
    },
    confirmRepo: () => {
      calls.push(['confirmRepo']);
      if (state.confirmAnswer) return ok(state.confirmAnswer);
      state.dev = { ...state.dev, repo: { ...REPO, branch: 'main' } };
      return ok({ ok: true, view: state.dev });
    },
    clearRepo: () => {
      calls.push(['clearRepo']);
      state.dev = { ...state.dev, repo: null };
      return ok(state.dev);
    },
    checkGh: () => {
      calls.push(['checkGh']);
      state.dev = { ...state.dev, gh: 'ok' };
      return ok(state.dev);
    },
    checkConnection: () => {
      calls.push(['checkConnection']);
      state.dev = { ...state.dev, claudeCode: { ...state.dev.claudeCode, file: state.checkFile } };
      return ok(state.dev);
    },
    withdrawHandoff: (id) => {
      calls.push(['withdrawHandoff', id]);
      const withdrawn = state.withdrawAnswer ?? state.dev.handoffs.some((h) => h.id === id);
      state.dev = { ...state.dev, handoffs: state.dev.handoffs.filter((h) => h.id !== id) };
      return ok({ withdrawn });
    },
    onDevStatus: (listener) => {
      devListeners.add(listener);
      return () => devListeners.delete(listener);
    },
  };
  return {
    api,
    state,
    named: (name: string) => calls.filter((c) => c[0] === name),
    push: (view: DevView) => {
      state.dev = view;
      for (const listener of devListeners) listener(view);
    },
  };
}

async function setup(initial: DevView = makeDev(), options: Parameters<typeof userEvent.setup>[0] = {}) {
  const fake = fakeApi(initial);
  const settings = createSettings(fake.api, { locale: 'uk' });
  render(
    <StrictMode>
      <SettingsApp settings={settings} translators={translators} />
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { ...fake, user: userEvent.setup(options) };
}

const section = (): HTMLElement => screen.getByRole('region', { name: t('settings.dev.title') });
const inDev = () => within(section());
const toggle = (title: MessageKey): HTMLElement => inDev().getByRole('switch', { name: t(title) });
const button = (name: MessageKey): HTMLElement => inDev().getByRole('button', { name: t(name) });
/** The collapsed «Manual setup» (M4b): the M4 configs live inside it. */
const manualSetup = (): HTMLDetailsElement => {
  const details = inDev().getByText(t('settings.dev.cc.manual.title')).closest('details');
  if (details === null) throw new Error('no manual setup details');
  return details;
};
const inManual = () => within(manualSetup());
const statuses = (): string[] =>
  inDev()
    .queryAllByRole('status')
    .map((el) => el.textContent);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('settings dev: switches and status', () => {
  it('all off by default: four switches unchecked, server off, no configs, no repo, gh unchecked, no events', async () => {
    await setup();
    for (const key of [
      'settings.dev.hooks.title',
      'settings.dev.mcp.title',
      'settings.dev.ci.title',
      'settings.dev.notices.title',
    ] as const) {
      const sw = toggle(key);
      expect(sw.getAttribute('aria-checked')).toBe('false');
      expect(sw.getAttribute('aria-describedby')).not.toBeNull();
    }
    expect(statuses()).toContain(t('settings.dev.server.off'));
    expect(inDev().queryByText(t('settings.dev.config.title'))).toBeNull();
    expect(inDev().getByText(t('settings.dev.repo.none'))).toBeTruthy();
    expect(inDev().getByText(t('settings.dev.gh.unknown'))).toBeTruthy();
    expect(inDev().getByText(t('settings.dev.lastEvent.none'))).toBeTruthy();
    expect(inDev().getByText(t('settings.dev.handoffs.empty'))).toBeTruthy();
  });

  it('a switch sends only its feature and shows main’s answer; focus stays on it', async () => {
    const h = await setup();
    const sw = toggle('settings.dev.mcp.title');
    await h.user.click(sw);
    expect(h.named('setDev')).toEqual([['setDev', { mcp: true }]]);
    expect(toggle('settings.dev.mcp.title').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(toggle('settings.dev.mcp.title'));
    await h.user.keyboard(' ');
    expect(h.named('setDev')).toEqual([
      ['setDev', { mcp: true }],
      ['setDev', { mcp: false }],
    ]);
  });

  it('the nav «Dev companion» focuses the section heading and marks itself current', async () => {
    const h = await setup();
    const nav = screen.getByRole('button', { name: t('settings.nav.dev') });
    await h.user.click(nav);
    expect(document.activeElement?.textContent).toBe(t('settings.dev.title'));
    expect(nav.getAttribute('aria-current')).toBe('true');
  });

  it('dev:status pushes update the section live (the server line is a status region)', async () => {
    const h = await setup();
    act(() => {
      h.push(listening());
    });
    expect(statuses()).toContain(t('settings.dev.server.listening', { port: PORT }));
    expect(toggle('settings.dev.hooks.title').getAttribute('aria-checked')).toBe('true');
    act(() => {
      h.push(makeDev({ hooks: true, server: { kind: 'no-secrets' }, token: 'locked' }));
    });
    expect(statuses()).toContain(t('settings.dev.server.no-secrets'));
    expect(inDev().getByText(t('settings.dev.token.locked'))).toBeTruthy();
    expect(inDev().getByText(t('settings.dev.config.notListening'))).toBeTruthy();
  });

  it('a port taken: «New port» asks main, the new status is announced, the row title takes focus (M4-24)', async () => {
    const h = await setup(makeDev({ hooks: true, server: { kind: 'port-busy' } }));
    expect(statuses()).toContain(t('settings.dev.server.port-busy'));
    await h.user.click(button('settings.dev.newPort'));
    expect(h.named('newPort')).toHaveLength(1);
    expect(inDev().queryByRole('button', { name: t('settings.dev.newPort') })).toBeNull();
    expect(statuses()).toContain(t('settings.dev.server.listening', { port: PORT }));
    // The live status line is not focused too (it would be read twice): the row's title is.
    expect(document.activeElement?.textContent).toBe(t('settings.dev.server.title'));
    expect(
      inDev()
        .getByText(t('settings.dev.server.listening', { port: PORT }))
        .hasAttribute('tabindex'),
    ).toBe(false);
    expect(inDev().getByText(t('settings.dev.copyAgain.title'))).toBeTruthy();
  });

  it('«New port» that ends without a listening server says nothing about success', async () => {
    const h = await setup(makeDev({ hooks: true, server: { kind: 'port-busy' } }));
    const stopped = makeDev({ hooks: true, server: { kind: 'no-secrets' } });
    h.api.newPort = () => Promise.resolve({ ok: true, data: stopped });
    await h.user.click(button('settings.dev.newPort'));
    expect(statuses()).toContain(t('settings.dev.server.no-secrets'));
    expect(statuses()).not.toContain(`✓ ${t('settings.dev.newPort.done')}`);
  });

  it('the section cannot be read → an alert, the rest of the page stays', async () => {
    const fake = fakeApi(makeDev());
    fake.state.devFails = true;
    render(<SettingsApp settings={createSettings(fake.api, { locale: 'uk' })} translators={translators} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(inDev().getByRole('alert').textContent).toBe(t('settings.dev.loadFailed'));
    expect(screen.getByRole('heading', { name: t('settings.ai.title') })).toBeTruthy();
  });

  it('the last Claude Code event shows its absolute date and time, whatever the clock says (M4-24)', async () => {
    const at = new Date(2026, 11, 8, 9, 5).getTime();
    // A clock days later changes nothing: the time is absolute (no «today» guess while rendering).
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 20, 12, 0) });
    await setup(makeDev({ lastEventAt: at }));
    expect(inDev().getByText(/^8 груд\.?, 09:05$/u)).toBeTruthy();
  });

  it('a switch main refused says it was not changed', async () => {
    const h = await setup();
    h.api.setDev = () => Promise.resolve({ ok: false, code: 'internal' });
    await h.user.click(toggle('settings.dev.mcp.title'));
    expect(statuses()).toContain(`✗ ${t('settings.dev.switch.failed')}`);
    expect(t('settings.dev.switch.failed')).toMatch(/^Не змінено/u);
    h.api.setDev = () => Promise.resolve({ ok: false, code: 'rate-limited' });
    await h.user.click(toggle('settings.dev.mcp.title'));
    expect(statuses()).toContain(`✗ ${t('settings.dev.switch.rate')}`);
    expect(toggle('settings.dev.mcp.title').getAttribute('aria-checked')).toBe('false');
    expect(inDev().getAllByText(t('settings.dev.off')).length).toBeGreaterThan(0);
  });
});

describe('settings dev: configs and token', () => {
  it('shows each enabled feature’s config masked; «Copy» asks main and shows «Copied» for a moment', async () => {
    const h = await setup(listening());
    expect(inManual().getByLabelText(t('settings.dev.snippet.hooks')).textContent).toBe(masked.hooks);
    expect(inManual().getByLabelText(t('settings.dev.snippet.mcp')).textContent).toBe(masked.mcpAdd);
    const copies = inManual().getAllByRole('button', { name: t('settings.dev.copy') });
    expect(copies).toHaveLength(2);
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(copies[1] as HTMLElement);
      await Promise.resolve();
    });
    expect(h.named('copySnippet')).toEqual([['copySnippet', 'mcp-add']]);
    expect(statuses()).toContain(`✓ ${t('settings.dev.copied')}`);
    act(() => {
      vi.advanceTimersByTime(COPY_FEEDBACK_MS);
    });
    expect(statuses()).not.toContain(`✓ ${t('settings.dev.copied')}`);
  });

  it('only the enabled features’ configs show', async () => {
    await setup(listening({ mcp: false }));
    expect(inDev().queryByLabelText(t('settings.dev.snippet.hooks'))).not.toBeNull();
    expect(inDev().queryByLabelText(t('settings.dev.snippet.mcp'))).toBeNull();
  });

  it('never renders a token character: after copying both, the DOM holds the mask only', async () => {
    const h = await setup(listening({ copyAgain: true }));
    for (const copy of inDev().getAllByRole('button', { name: t('settings.dev.copy') })) await h.user.click(copy);
    // Main got the real text; the page never did.
    expect(h.state.clipboard.join('\n')).toContain(FAKE_TOKEN);
    const html = document.documentElement.outerHTML;
    expect(html).not.toContain(FAKE_TOKEN);
    const after = html.split('Bearer ').slice(1);
    expect(after.length).toBeGreaterThan(0);
    for (const rest of after) expect(rest.startsWith(TOKEN_MASK)).toBe(true);
  });

  it('a refused copy says why', async () => {
    const h = await setup(listening());
    h.state.copyAnswer = { ok: false, code: 'not-listening' };
    await h.user.click(inManual().getAllByRole('button', { name: t('settings.dev.copy') })[0] as HTMLElement);
    expect(statuses()).toContain(`✗ ${t('settings.dev.copy.not-listening')}`);
  });

  it('«Copy the configs again» shows while main says so', async () => {
    const h = await setup(listening({ copyAgain: true }));
    expect(inDev().getByRole('group', { name: t('settings.dev.copyAgain.title') })).toBeTruthy();
    act(() => {
      h.push(listening());
    });
    expect(inDev().queryByRole('group', { name: t('settings.dev.copyAgain.title') })).toBeNull();
  });

  it('«Change token» asks first: cancel sends nothing, confirm rotates once and says copy again', async () => {
    const h = await setup(listening());
    const rotate = button('settings.dev.rotate');
    // Before the dialog: the button's description already says the old configs stop working (M4-24 B2).
    const note = document.getElementById(rotate.getAttribute('aria-describedby') ?? '');
    expect(note?.textContent).toBe(t('settings.dev.rotate.confirm.body'));
    await h.user.click(rotate);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.dev.rotate.confirm.title') });
    await h.user.click(within(dialog).getByRole('button', { name: t('settings.cancel') }));
    expect(h.named('rotateToken')).toHaveLength(0);
    expect(document.activeElement).toBe(rotate);
    await h.user.click(rotate);
    await h.user.click(screen.getByRole('button', { name: t('settings.dev.rotate.confirm.confirm') }));
    expect(h.named('rotateToken')).toHaveLength(1);
    expect(statuses()).toContain(`✓ ${t('settings.dev.rotate.done')}`);
    expect(inDev().getByText(t('settings.dev.copyAgain.title'))).toBeTruthy();
  });

  it.each(['no-secrets', 'locked', 'write-failed'] as const)('a refused rotation (%s) says why', async (code) => {
    const h = await setup(listening());
    h.state.rotateAnswer = { ok: false, code };
    await h.user.click(button('settings.dev.rotate'));
    await h.user.click(screen.getByRole('button', { name: t('settings.dev.rotate.confirm.confirm') }));
    expect(statuses()).toContain(`✗ ${t(`settings.dev.rotate.${code}`)}`);
  });
});

// Plan M4b criterion 7: the plugin row, its status codes in words, «Check connection», the manual configs collapsed.
describe('settings dev: Claude Code (M4b)', () => {
  const cc = (claudeCode: Partial<DevView['claudeCode']>, over: Partial<DevView> = {}): DevView =>
    listening({ claudeCode: { file: 'written', mcpPort: 'default', last: null, both: false, ...claudeCode }, ...over });
  const row = () => {
    const title = inDev().getByRole('heading', { name: t('settings.dev.cc.title') });
    const element = title.closest('div')?.parentElement;
    if (element === null || element === undefined) throw new Error('no Claude Code row');
    return within(element);
  };

  it('shows only while hooks or MCP is on, first after the switches', async () => {
    await setup();
    expect(inDev().queryByRole('heading', { name: t('settings.dev.cc.title') })).toBeNull();
    cleanup();
    await setup(listening({ mcp: false }));
    const headings = inDev()
      .getAllByRole('heading', { level: 3 })
      .map((h) => h.textContent);
    expect(headings.indexOf(t('settings.dev.cc.title'))).toBe(headings.indexOf(t('settings.dev.notices.title')) + 1);
  });

  it('the two commands as text, each with «Copy» → dev:copy plugin-marketplace | plugin-install', async () => {
    const h = await setup(cc({}));
    expect(row().getByLabelText(t('settings.dev.cc.step.marketplace')).textContent).toBe(
      CLAUDE_CODE_COMMANDS.marketplace,
    );
    expect(row().getByLabelText(t('settings.dev.cc.step.install')).textContent).toBe(CLAUDE_CODE_COMMANDS.install);
    const copies = row().getAllByRole('button', { name: t('settings.dev.copy') });
    expect(copies).toHaveLength(2);
    for (const copy of copies) await h.user.click(copy);
    expect(h.named('copySnippet')).toEqual([
      ['copySnippet', 'plugin-marketplace'],
      ['copySnippet', 'plugin-install'],
    ]);
    expect(row().getByText(t('settings.dev.cc.restartHint'))).toBeTruthy();
    for (const line of [...CLAUDE_CODE_COMMANDS.update, ...CLAUDE_CODE_COMMANDS.uninstall])
      expect(row().getByText(line)).toBeTruthy();
  });

  it('status in words: none, plugin, manual (with the time), both', async () => {
    const at = Date.UTC(2026, 11, 19, 10, 5);
    const time = formatWhen('uk', at);
    await setup(cc({}));
    expect(statuses()).toContain(t('settings.dev.cc.status.none'));
    cleanup();
    await setup(cc({ last: { at, via: 'plugin' } }));
    expect(statuses()).toContain(t('settings.dev.cc.status.plugin', { time }));
    cleanup();
    const h = await setup(cc({ last: { at, via: 'manual' } }));
    expect(statuses()).toContain(t('settings.dev.cc.status.manual', { time }));
    expect(statuses()).not.toContain(`✗ ${t('settings.dev.cc.status.both')}`);
    act(() => {
      h.push(cc({ last: { at, via: 'plugin' }, both: true }));
    });
    expect(statuses()).toContain(`✗ ${t('settings.dev.cc.status.both')}`);
  });

  it.each([
    ['failed', 'settings.dev.cc.file.failed'],
    ['temp-profile', 'settings.dev.cc.file.tempProfile'],
    ['missing', 'settings.dev.cc.file.missing'],
    ['mismatch', 'settings.dev.cc.file.mismatch'],
  ] as const)('file %s says what to do', async (file, key) => {
    await setup(cc({ file }));
    expect(statuses()).toContain(`✗ ${t(key)}`);
  });

  it('file written / off: no file line', async () => {
    for (const file of ['written', 'off'] as const) {
      await setup(cc({ file }));
      expect(statuses().filter((s) => s.startsWith('✗'))).toEqual([]);
      cleanup();
    }
  });

  it('the /mcp → Reconnect hint shows with MCP on only', async () => {
    await setup(cc({}));
    const hint = row().getByText((_, el) => el?.tagName === 'P' && el.textContent.includes('Reconnect'));
    expect(within(hint).getByText('/mcp').tagName).toBe('CODE');
    // The name `/mcp` lists for a plugin server (M4B-00 probe: `plugin:<plugin>:<server>`).
    expect(within(hint).getByText('plugin:pixmates:pixmates').tagName).toBe('CODE');
    cleanup();
    await setup(cc({}, { mcp: false }));
    expect(row().queryByText('/mcp')).toBeNull();
  });

  it('another port: says both ports; «Use port 47311» asks first, then takes a new port once', async () => {
    const h = await setup(cc({ mcpPort: 'other' }));
    expect(row().getByText(t('settings.dev.cc.port.other', { port: PORT, default: DEV_PLUGIN_PORT }))).toBeTruthy();
    const use = row().getByRole('button', { name: t('settings.dev.cc.usePort', { default: DEV_PLUGIN_PORT }) });
    await h.user.click(use);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.dev.cc.usePort.confirm.title') });
    expect(
      within(dialog).getByText(t('settings.dev.cc.usePort.confirm.body', { default: DEV_PLUGIN_PORT })),
    ).toBeTruthy();
    await h.user.click(within(dialog).getByRole('button', { name: t('settings.cancel') }));
    expect(h.named('newPort')).toHaveLength(0);
    await h.user.click(use);
    await h.user.click(screen.getByRole('button', { name: t('settings.dev.cc.usePort.confirm.confirm') }));
    expect(h.named('newPort')).toHaveLength(1);
  });

  it.each(['port-busy', 'no-secrets', 'off'] as const)(
    'server %s with a feature on: the row says the plugin cannot connect, also after «Check connection»',
    async (kind) => {
      const h = await setup(cc({ file: 'off' }, { server: { kind } }));
      h.state.checkFile = 'off';
      const line = `✗ ${t('settings.dev.cc.notRunning')}`;
      expect(
        row()
          .getAllByRole('status')
          .map((el) => el.textContent),
      ).toContain(line);
      await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
      expect(
        row()
          .getAllByRole('status')
          .map((el) => el.textContent),
      ).toContain(line);
      act(() => {
        h.push(cc({}));
      });
      expect(statuses()).not.toContain(line);
    },
  );

  const move = async (h: Awaited<ReturnType<typeof setup>>): Promise<void> => {
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.usePort', { default: DEV_PLUGIN_PORT }) }));
    await h.user.click(screen.getByRole('button', { name: t('settings.dev.cc.usePort.confirm.confirm') }));
  };

  it('«Use port 47311» says done only when the server listens there', async () => {
    const h = await setup(cc({ mcpPort: 'other' }));
    h.state.movedTo = { kind: 'listening', port: DEV_PLUGIN_PORT };
    await move(h);
    expect(statuses()).toContain(`✓ ${t('settings.dev.cc.usePort.done')}`);
  });

  it('«Use port 47311» while it is still taken: says so with the port it got, not done', async () => {
    const h = await setup(cc({ mcpPort: 'other' }));
    h.state.movedTo = { kind: 'listening', port: 50_123 };
    await move(h);
    expect(statuses()).toContain(`✗ ${t('settings.dev.cc.usePort.taken', { port: 50_123, default: DEV_PLUGIN_PORT })}`);
    expect(statuses()).not.toContain(`✓ ${t('settings.dev.cc.usePort.done')}`);
  });

  it.each(['no-secrets', 'port-busy'] as const)(
    '«Use port 47311» that stops the server (%s): not done',
    async (kind) => {
      const h = await setup(cc({ mcpPort: 'other' }));
      h.state.movedTo = { kind };
      await move(h);
      expect(statuses()).toContain(`✗ ${t('settings.dev.cc.usePort.stopped', { default: DEV_PLUGIN_PORT })}`);
      expect(statuses()).not.toContain(`✓ ${t('settings.dev.cc.usePort.done')}`);
    },
  );

  it.each([
    ['internal', 'settings.dev.cc.requestFailed'],
    ['rate-limited', 'settings.dev.code.rate-limited'],
  ] as const)('a check or a move main refused (%s) does not talk about saving', async (code, key) => {
    const h = await setup(cc({ mcpPort: 'other' }));
    h.api.checkConnection = () => Promise.resolve({ ok: false, code });
    h.api.newPort = () => Promise.resolve({ ok: false, code });
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
    expect(statuses()).toContain(`✗ ${t(key)}`);
    h.api.checkConnection = () => ok(h.state.dev);
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
    expect(statuses()).not.toContain(`✗ ${t(key)}`);
    await move(h);
    expect(statuses()).toContain(`✗ ${t(key)}`);
  });

  it('the «file is in place» note goes away when the file does', async () => {
    const h = await setup(cc({}));
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
    expect(statuses()).toContain(`✓ ${t('settings.dev.cc.checkOk')}`);
    act(() => {
      h.push(cc({ file: 'failed' }));
    });
    expect(statuses()).not.toContain(`✓ ${t('settings.dev.cc.checkOk')}`);
  });

  it('«Use port» is busy while the move runs: a second press opens nothing', async () => {
    const h = await setup(cc({ mcpPort: 'other' }));
    let finish: (value: IpcResult<DevView>) => void = () => undefined;
    h.api.newPort = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const use = row().getByRole('button', { name: t('settings.dev.cc.usePort', { default: DEV_PLUGIN_PORT }) });
    await h.user.click(use);
    await h.user.click(screen.getByRole('button', { name: t('settings.dev.cc.usePort.confirm.confirm') }));
    expect(use.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(use);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => {
      finish({ ok: true, data: cc({ mcpPort: 'other' }) });
      await Promise.resolve();
    });
    expect(use.getAttribute('aria-disabled')).toBe('false');
  });

  it('«Check connection» asks main; in place → a ✓ note, a problem → the file line', async () => {
    const h = await setup(cc({}));
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
    expect(h.named('checkConnection')).toHaveLength(1);
    expect(statuses()).toContain(`✓ ${t('settings.dev.cc.checkOk')}`);
    h.state.checkFile = 'mismatch';
    await h.user.click(row().getByRole('button', { name: t('settings.dev.cc.check') }));
    expect(statuses()).toContain(`✗ ${t('settings.dev.cc.file.mismatch')}`);
    expect(statuses()).not.toContain(`✓ ${t('settings.dev.cc.checkOk')}`);
  });

  it('the manual configs sit in a collapsed <details>; «copy again» opens it', async () => {
    const h = await setup(cc({}));
    expect(manualSetup().open).toBe(false);
    expect(within(manualSetup()).getByText(t('settings.dev.config.title'))).toBeTruthy();
    act(() => {
      h.push(cc({}, { copyAgain: true }));
    });
    expect(manualSetup().open).toBe(true);
  });

  it('no token character anywhere in the row or the page', async () => {
    const h = await setup(cc({ last: { at: 5, via: 'plugin' } }));
    for (const copy of row().getAllByRole('button', { name: t('settings.dev.copy') })) await h.user.click(copy);
    expect(document.documentElement.outerHTML).not.toContain(FAKE_TOKEN);
  });

  it('follows a live locale switch: the row re-renders in English', async () => {
    const h = await setup(cc({ last: { at: 5, via: 'plugin' } }));
    const en = createTranslator('en');
    await h.user.click(screen.getByRole('radio', { name: 'English' }));
    expect(inDevEn().getByRole('heading', { name: en('settings.dev.cc.title') })).toBeTruthy();
    expect(screen.getByRole('button', { name: en('settings.dev.cc.check') })).toBeTruthy();
    expect(screen.getByText(en('settings.dev.cc.manual.title'))).toBeTruthy();
    expect(screen.queryByText(t('settings.dev.cc.title'))).toBeNull();
  });
});

const inDevEn = () => within(screen.getByRole('region', { name: createTranslator('en')('settings.dev.title') }));

describe('settings dev: repository', () => {
  it('pick → the resolved slug and folder are shown for confirmation; nothing stored until «Yes, watch»', async () => {
    const h = await setup(makeDev({ ci: true }));
    expect(inDev().getByText(t('settings.dev.repo.desc'))).toBeTruthy();
    await h.user.click(button('settings.dev.repo.pick'));
    expect(h.named('pickRepo')).toHaveLength(1);
    const box = inDev().getByRole('group', { name: t('settings.dev.repo.confirm.title') });
    expect(within(box).getByText(REPO.slug)).toBeTruthy();
    expect(within(box).getByText(REPO.path)).toBeTruthy();
    expect(document.activeElement?.textContent).toBe(t('settings.dev.repo.confirm.title'));
    expect(h.named('confirmRepo')).toHaveLength(0);
    await h.user.click(within(box).getByRole('button', { name: t('settings.dev.repo.confirm.yes') }));
    expect(h.named('confirmRepo')).toHaveLength(1);
    expect(inDev().queryByRole('group', { name: t('settings.dev.repo.confirm.title') })).toBeNull();
    expect(inDev().getByText('main')).toBeTruthy();
    expect(statuses()).toContain(`✓ ${t('settings.dev.repo.watching', { slug: REPO.slug })}`);
    expect(document.activeElement).toBe(button('settings.dev.repo.pick'));
  });

  it('«Cancel» on the confirmation stores nothing and returns focus to the pick button', async () => {
    const h = await setup();
    await h.user.click(button('settings.dev.repo.pick'));
    const box = inDev().getByRole('group', { name: t('settings.dev.repo.confirm.title') });
    await h.user.click(within(box).getByRole('button', { name: t('settings.cancel') }));
    expect(h.named('confirmRepo')).toHaveLength(0);
    expect(inDev().getByText(t('settings.dev.repo.none'))).toBeTruthy();
    expect(document.activeElement).toBe(button('settings.dev.repo.pick'));
  });

  const pickCodes = DEV_PICK_CODES.filter((code) => code !== 'cancelled');
  it.each(pickCodes)('a pick refused with %s shows its own message', async (code) => {
    const h = await setup();
    h.state.pickAnswer = { ok: false, code };
    await h.user.click(button('settings.dev.repo.pick'));
    expect(statuses()).toContain(`✗ ${t(`settings.dev.code.${code}`)}`);
    expect(inDev().queryByRole('group', { name: t('settings.dev.repo.confirm.title') })).toBeNull();
  });

  it('every code has distinct text; unsupported-repo explains the safety refusal', () => {
    const texts = [...new Set([...pickCodes, ...DEV_WATCH_ISSUES, 'no-pending' as const])].map((code) =>
      t(`settings.dev.code.${code}`),
    );
    expect(new Set(texts).size).toBe(texts.length);
    for (const locale of ['uk', 'en'] as const) {
      const text = createTranslator(locale)('settings.dev.code.unsupported-repo');
      expect(text).toMatch(/network|мереж/iu);
      expect(text).toMatch(/symlink/u);
      expect(text).toContain('.git');
    }
  });

  it('a cancelled dialog says nothing', async () => {
    const h = await setup();
    h.state.pickAnswer = { ok: false, code: 'cancelled' };
    await h.user.click(button('settings.dev.repo.pick'));
    expect(statuses().filter((text) => text !== '' && text !== t('settings.dev.server.off'))).toEqual([]);
  });

  it.each(['no-pending', 'superseded'] as const)('a confirmation refused with %s says why', async (code) => {
    const h = await setup();
    h.state.confirmAnswer = { ok: false, code };
    await h.user.click(button('settings.dev.repo.pick'));
    await h.user.click(button('settings.dev.repo.confirm.yes'));
    expect(statuses()).toContain(`✗ ${t(`settings.dev.code.${code}`)}`);
    expect(inDev().getByText(t('settings.dev.repo.none'))).toBeTruthy();
  });

  it('a stored repo shows slug, folder, branch and the watcher’s issue; «Remove» clears it', async () => {
    const h = await setup(
      makeDev({ ci: true, watching: true, repo: { ...REPO, branch: 'feat/m4' }, issue: 'unsupported-repo' }),
    );
    expect(inDev().getByText(REPO.slug)).toBeTruthy();
    expect(inDev().getByText(REPO.path)).toBeTruthy();
    expect(inDev().getByText('feat/m4')).toBeTruthy();
    expect(inDev().getByText(t('settings.dev.repo.state.watching'))).toBeTruthy();
    expect(statuses()).toContain(`✗ ${t('settings.dev.code.unsupported-repo')}`);
    await h.user.click(button('settings.dev.repo.clear'));
    expect(h.named('clearRepo')).toHaveLength(1);
    expect(inDev().getByText(t('settings.dev.repo.none'))).toBeTruthy();
    expect(document.activeElement).toBe(button('settings.dev.repo.pick'));
  });

  it.each(DEV_WATCH_ISSUES)('the watcher issue %s shows its message', async (issue) => {
    await setup(makeDev({ ci: true, repo: REPO, issue }));
    expect(statuses()).toContain(`✗ ${t(`settings.dev.code.${issue}`)}`);
  });

  it('the watcher issue shows only with a repo and the watcher on (M4-24)', async () => {
    const h = await setup(makeDev({ ci: false, repo: REPO, issue: 'not-authed' }));
    expect(statuses()).not.toContain(`✗ ${t('settings.dev.code.not-authed')}`);
    act(() => {
      h.push(makeDev({ ci: true, repo: null, issue: 'not-authed' }));
    });
    expect(statuses()).not.toContain(`✗ ${t('settings.dev.code.not-authed')}`);
    act(() => {
      h.push(makeDev({ ci: true, repo: REPO, issue: 'not-authed' }));
    });
    expect(statuses()).toContain(`✗ ${t('settings.dev.code.not-authed')}`);
  });

  it('«Choose repository» keeps its name while main checks; «перевіряю…» is its own status line', async () => {
    const h = await setup();
    let answer: (value: IpcResult<ResponseOf<'dev:pick-repo'>>) => void = () => undefined;
    h.api.pickRepo = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await h.user.click(button('settings.dev.repo.pick'));
    expect(button('settings.dev.repo.pick').getAttribute('aria-disabled')).toBe('true');
    expect(statuses()).toContain(t('settings.dev.repo.picking'));
    await act(async () => {
      answer({ ok: true, data: { ok: false, code: 'cancelled' } });
      await Promise.resolve();
    });
    expect(statuses()).not.toContain(t('settings.dev.repo.picking'));
  });

  it('«Cancel» is busy while the confirmation runs: a press does nothing until main answers', async () => {
    const h = await setup();
    let answer: (value: IpcResult<ResponseOf<'dev:confirm-repo'>>) => void = () => undefined;
    h.api.confirmRepo = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await h.user.click(button('settings.dev.repo.pick'));
    await h.user.click(button('settings.dev.repo.confirm.yes'));
    const cancel = inDev().getByRole('button', { name: t('settings.cancel') });
    expect(cancel.getAttribute('aria-disabled')).toBe('true');
    await h.user.click(cancel);
    expect(inDev().getByRole('group', { name: t('settings.dev.repo.confirm.title') })).toBeTruthy();
    await act(async () => {
      answer({ ok: true, data: { ok: false, code: 'no-pending' } });
      await Promise.resolve();
    });
    expect(inDev().queryByRole('group', { name: t('settings.dev.repo.confirm.title') })).toBeNull();
  });
});

describe('settings dev: gh and handoffs', () => {
  it('gh not signed in: the hint names gh auth login and the GH_TOKEN limit; «Check gh» asks main', async () => {
    const h = await setup(makeDev({ gh: 'not-authed' }));
    expect(inDev().getByText(t('settings.dev.gh.not-authed'))).toBeTruthy();
    const hint = inDev().getByText('gh auth login').parentElement;
    expect(hint?.textContent).toContain('GH_TOKEN');
    await h.user.click(button('settings.dev.gh.check'));
    expect(h.named('checkGh')).toHaveLength(1);
    expect(inDev().getByText(t('settings.dev.gh.ok'))).toBeTruthy();
  });

  it('gh not installed: the install hint', async () => {
    await setup(makeDev({ gh: 'not-installed' }));
    expect(inDev().getByText('cli.github.com').parentElement?.textContent).toContain('GitHub CLI');
  });

  const handoffs = [
    { id: 7, title: 'Полагодити тест', createdAt: Date.now() - 60_000, tainted: false },
    { id: 9, title: 'Виправити CI', createdAt: Date.now() - 30_000, tainted: true },
  ];

  it('lists the waiting handoffs with a plural count and the tainted badge', async () => {
    await setup(makeDev({ handoffs }));
    expect(inDev().getByText(t('settings.dev.handoffs.count', { count: 2 }))).toBeTruthy();
    const list = inDev().getByRole('list', { name: t('settings.dev.handoffs.title') });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).queryByText(t('chat.handoff.tainted'))).toBeNull();
    // The badge explains itself as text, not only through `title` (M4-24 B2).
    expect(within(rows[1] as HTMLElement).getByText(t('chat.handoff.tainted')).textContent).toBe(
      `${t('chat.handoff.tainted')} ${t('chat.handoff.taintedHint')}`,
    );
    expect(t('settings.dev.handoffs.count', { count: 5 })).toBe('5 передач чекають');
    expect(t('settings.dev.handoffs.count', { count: 1 })).toBe('1 передача чекає');
  });

  it('«Withdraw» asks first, withdraws that row, focus goes to the next row’s «Withdraw»', async () => {
    const h = await setup(makeDev({ handoffs }));
    const withdraws = inDev().getAllByRole('button', { name: /^Відкликати «/u });
    await h.user.click(withdraws[0] as HTMLElement);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.dev.handoffs.confirm.title') });
    expect(dialog.textContent).toContain('Полагодити тест');
    await h.user.click(within(dialog).getByRole('button', { name: t('settings.dev.handoffs.confirm.confirm') }));
    expect(h.named('withdrawHandoff')).toEqual([['withdrawHandoff', 7]]);
    expect(inDev().queryByText('Полагодити тест')).toBeNull();
    expect(statuses()).toContain(`✓ ${t('settings.dev.handoffs.withdrawn')}`);
    const left = inDev().getByRole('button', {
      name: t('settings.dev.handoffs.withdrawNamed', { title: 'Виправити CI' }),
    });
    expect(document.activeElement).toBe(left);
  });

  it('a handoff taken meanwhile: says so and reads the queue again', async () => {
    const h = await setup(makeDev({ handoffs }));
    h.state.withdrawAnswer = false;
    const reads = h.named('getDev').length;
    await h.user.click(inDev().getAllByRole('button', { name: /^Відкликати «/u })[1] as HTMLElement);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.dev.handoffs.confirm.title') });
    await h.user.click(within(dialog).getByRole('button', { name: t('settings.dev.handoffs.confirm.confirm') }));
    expect(statuses()).toContain(`✗ ${t('settings.dev.handoffs.gone')}`);
    expect(h.named('getDev')).toHaveLength(reads + 1);
    expect(inDev().queryByText('Виправити CI')).toBeNull();
  });
});

describe('settings dev: wording (M4-24)', () => {
  const uk = createTranslator('uk');
  const en = createTranslator('en');
  const placeholders = (text: string): string[] => [...text.matchAll(/\{\{(\w+)\}\}/gu)].map((m) => m[1] ?? '').sort();

  it('every settings.dev.* key exists in uk and en, non-empty, with the same placeholders', () => {
    const keys = [...new Set([...Object.keys(ukJson), ...Object.keys(enJson)])].filter((k) =>
      k.startsWith('settings.dev.'),
    );
    expect(keys.length).toBeGreaterThan(80);
    for (const key of keys) {
      const a = (ukJson as Record<string, string | undefined>)[key];
      const b = (enJson as Record<string, string | undefined>)[key];
      expect({ key, uk: typeof a, en: typeof b }).toEqual({ key, uk: 'string', en: 'string' });
      expect(a?.trim().length, key).toBeGreaterThan(0);
      expect(b?.trim().length, key).toBeGreaterThan(0);
      expect({ key, vars: placeholders(a ?? '') }).toEqual({ key, vars: placeholders(b ?? '') });
    }
  });

  it('switch states are spelled out; rotating: the plugin follows by itself, only manual configs need a re-paste', () => {
    expect([uk('settings.dev.on'), uk('settings.dev.off')]).toEqual(['увімкнено', 'вимкнено']);
    for (const key of ['settings.dev.rotate.confirm.body', 'settings.dev.rotate.done'] as const) {
      expect(uk(key)).toMatch(/плагін.*сам.*ручні конфіги/isu);
      expect(en(key)).toMatch(/plugin.*itself.*manual configs/isu);
    }
    expect(uk('settings.dev.code.unsupported-git')).toContain('2.42');
    expect(en('settings.dev.code.unsupported-git')).toContain('2.42');
  });
});

describe('settings dev: store order (M4-24)', () => {
  it('a dev:get answer that lands after a newer dev:status push is dropped', async () => {
    const fake = fakeApi(makeDev());
    let answer: (value: IpcResult<DevView>) => void = () => undefined;
    fake.api.getDev = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const settings = createSettings(fake.api, { locale: 'uk' });
    const loading = settings.actions.load();
    fake.push(listening());
    answer({ ok: true, data: makeDev() });
    await loading;
    const { dev } = settings.store.getState();
    expect(dev.kind === 'ready' ? dev.view.server : undefined).toEqual({ kind: 'listening', port: PORT });
  });

  it('a withdraw reads main’s view again instead of patching it', async () => {
    const view = makeDev({ handoffs: [{ id: 7, title: 'A', createdAt: 1, tainted: false }] });
    const fake = fakeApi(view);
    const settings = createSettings(fake.api, { locale: 'uk' });
    await settings.actions.load();
    const reads = fake.named('getDev').length;
    expect(await settings.actions.withdrawHandoff(7)).toBe('ok');
    expect(fake.named('getDev')).toHaveLength(reads + 1);
    const { dev } = settings.store.getState();
    expect(dev.kind === 'ready' ? dev.view.handoffs : undefined).toEqual([]);
  });
});
