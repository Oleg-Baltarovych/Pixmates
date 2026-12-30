// @vitest-environment jsdom
// The settings window (plan M2-23, D-36/D-37, UI-GUIDE §3): nothing pre-selected, the write-only key (trimmed, never
// shown back, the custom key sent with the destination shown, `stale-destination` reloads the view), `ai:set` refusals,
// cloud presets off without `safeStorage`, the budget floor, the meters, the provider check, «Reset keys» and the memory
// editor with its confirmations. The page decides nothing: it calls the preload API and shows what main answers.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { DAILY_BUDGET_MIN, MEASURED_HINT_MIN_MESSAGES, MEMORY_FACTS } from '../../../src/content/ai.ts';
import { createTranslator, type Locale, type MessageKey } from '../../../src/i18n/translator.ts';
import { SettingsApp } from '../../../src/renderer/settings/SettingsApp.tsx';
import { createSettings } from '../../../src/renderer/settings/store.ts';
import type { IpcResult, ResponseOf, SettingsApi } from '../../../src/shared/ipc.ts';
import { createTranslators } from '../../../src/renderer/shared/locale.ts';

const t = createTranslator('uk');
const translators = createTranslators();
/** A fake key: never a real one. */
const FAKE_KEY = 'sk-ant-FAKE-settings-ui-0123456789';
const CUSTOM_URL = 'https://llm.example.test/v1';
const CUSTOM_ORIGIN = 'https://llm.example.test';

type AiView = ResponseOf<'ai:get'>;
type Usage = ResponseOf<'ai:usage'>;
type Fact = ResponseOf<'memory:list'>['facts'][number];

const makeView = (over: Partial<AiView> = {}): AiView => ({
  preset: null,
  model: null,
  baseUrl: null,
  dailyTokenBudget: 500_000,
  secrets: 'available',
  keysLocked: false,
  keyDestination: null,
  keySaved: { haiku: false, opus: false, 'openai-compatible': false },
  ...over,
});

const tally = (tokens: number, costMicroUsd: number, requests: number) => ({ tokens, costMicroUsd, requests });
const makeUsage = (over: Partial<Extract<Usage, { kind: 'ok' }>> = {}): Usage => ({
  kind: 'ok',
  day: tally(12_345, 4_000, 3),
  month: tally(234_567, 51_000, 42),
  dailyTokenBudget: 500_000,
  perMessage: null,
  ...over,
});

const fact = (id: number, text: string, source: Fact['source'] = 'model'): Fact => ({
  id,
  text,
  source,
  createdAt: id,
  updatedAt: id,
});

const ok = <T,>(data: T): Promise<IpcResult<T>> => Promise.resolve({ ok: true, data });

/** A preload stand-in: records every call; answers come from mutable fields. */
function fakeApi(initial: { view?: AiView; usage?: Usage; facts?: Fact[] } = {}) {
  const state = {
    view: initial.view ?? makeView(),
    usage: initial.usage ?? makeUsage(),
    facts: initial.facts ?? [],
    getFails: false,
    setAiAnswer: undefined as ResponseOf<'ai:set'> | undefined,
    setKeyAnswer: { ok: true } as ResponseOf<'ai:set-key'>,
    testAnswer: { ok: true } as ResponseOf<'ai:test'>,
    updateAnswer: { ok: true } as ResponseOf<'memory:update'>,
    clearAnswer: undefined as ResponseOf<'memory:clear'> | undefined,
    resetAnswer: { ok: true } as ResponseOf<'ai:reset-keys'>,
    locale: 'uk' as Locale,
    setLocaleFails: false,
  };
  const calls: unknown[][] = [];
  const sectionListeners = new Set<(payload: { section: 'memory' }) => void>();
  /** When set, `listMemory` / `usage` / `getAi` answers wait for `release()` (out-of-order answers). */
  const held: { release: () => void }[] = [];
  let hold = false;
  const later = <T,>(answer: () => T): Promise<IpcResult<T>> => {
    if (!hold) return ok(answer());
    return new Promise((resolve) => {
      // The answer is read when the request is sent (main's state at that time).
      const data = answer();
      held.push({
        release: () => {
          resolve({ ok: true, data });
        },
      });
    });
  };
  const notYet = (): Promise<{ ok: false; code: 'forbidden' }> => Promise.resolve({ ok: false, code: 'forbidden' });
  const api: SettingsApi = {
    getLocale: () => ok({ locale: state.locale }),
    setLocale: (locale) => {
      calls.push(['setLocale', locale]);
      if (state.setLocaleFails) return Promise.resolve({ ok: false, code: 'rate-limited' });
      state.locale = locale;
      return ok({ locale });
    },
    getAi: () => {
      calls.push(['getAi']);
      return state.getFails ? Promise.resolve({ ok: false, code: 'internal' }) : later(() => state.view);
    },
    setAi: (change) => {
      calls.push(['setAi', change]);
      if (state.setAiAnswer) return ok(state.setAiAnswer);
      // Only the fields sent (as main's partial change): an absent field keeps the stored value.
      state.view = {
        ...state.view,
        ...(change.preset === undefined ? {} : { preset: change.preset }),
        ...(change.model === undefined ? {} : { model: change.model }),
        ...(change.baseUrl === undefined ? {} : { baseUrl: change.baseUrl }),
        ...(change.dailyTokenBudget === undefined ? {} : { dailyTokenBudget: change.dailyTokenBudget }),
      };
      return ok({ ok: true, view: state.view });
    },
    setKey: (request) => {
      calls.push(['setKey', request]);
      return ok(state.setKeyAnswer);
    },
    clearKey: (preset) => {
      calls.push(['clearKey', preset]);
      return ok({ ok: true });
    },
    resetKeys: () => {
      calls.push(['resetKeys']);
      return ok(state.resetAnswer);
    },
    testProvider: () => {
      calls.push(['test']);
      return ok(state.testAnswer);
    },
    usage: () => {
      calls.push(['usage']);
      return later(() => state.usage);
    },
    listMemory: () => {
      calls.push(['listMemory']);
      return later(() => ({ facts: state.facts }));
    },
    updateMemory: (id, text) => {
      calls.push(['updateMemory', id, text]);
      return ok(state.updateAnswer);
    },
    deleteMemory: (id) => {
      calls.push(['deleteMemory', id]);
      const before = state.facts.length;
      state.facts = state.facts.filter((f) => f.id !== id);
      return ok({ deleted: state.facts.length < before });
    },
    clearMemory: () => {
      calls.push(['clearMemory']);
      const answer = state.clearAnswer ?? { ok: true, deleted: state.facts.length };
      if (answer.ok) state.facts = [];
      return ok(answer);
    },
    openLink: (url) => {
      calls.push(['openLink', url]);
    },
    onShowSection: (listener) => {
      sectionListeners.add(listener);
      return () => sectionListeners.delete(listener);
    },
    // The «Dev companion» section (M4-19) is tested in settings-dev.test.tsx: here it reads all off.
    getDev: () =>
      ok({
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
      }),
    setDev: notYet,
    copySnippet: notYet,
    rotateToken: notYet,
    newPort: notYet,
    pickRepo: notYet,
    confirmRepo: notYet,
    clearRepo: notYet,
    checkGh: notYet,
    checkConnection: notYet,
    withdrawHandoff: notYet,
    onDevStatus: () => () => undefined,
  };
  return {
    api,
    state,
    calls,
    named: (name: string) => calls.filter((c) => c[0] === name),
    showSection: (section: 'memory') => {
      for (const listener of sectionListeners) listener({ section });
    },
    holdAnswers: (on: boolean) => {
      hold = on;
    },
    held,
  };
}

async function setup(initial: Parameters<typeof fakeApi>[0] = {}) {
  const fake = fakeApi(initial);
  const settings = createSettings(fake.api, { locale: 'uk' });
  const view = render(
    <StrictMode>
      <SettingsApp settings={settings} translators={translators} />
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { ...fake, view, user: userEvent.setup() };
}

/** The «Save» of the form that holds `field` (every row has its own). */
const saveOf = (field: HTMLElement): HTMLElement =>
  within(field.closest('form') as HTMLElement).getByRole('button', { name: t('settings.save') });
const radio = (name: string): HTMLInputElement =>
  screen.getByRole<HTMLInputElement>('radio', { name: new RegExp(name) });
const keyField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(t('settings.key.label'));

afterEach(() => {
  cleanup();
});

describe('settings: load', () => {
  it('nothing is pre-selected: every preset card is unchecked and the page says no AI is chosen (D-36)', async () => {
    await setup();
    for (const name of ['Ollama', 'Claude Haiku', 'Claude Opus', 'OpenAI-сумісний']) {
      expect(radio(name).checked, name).toBe(false);
    }
    expect(screen.getByText(t('settings.provider.none'))).toBeTruthy();
    expect(screen.queryByLabelText(t('settings.key.label'))).toBeNull();
    // The nav starts at «General», the first section (LS-06).
    expect(screen.getByRole('button', { name: t('settings.nav.general') }).getAttribute('aria-current')).toBe('true');
  });

  it('the page has a (visually hidden) h1, which takes focus once loaded (M2-29 review)', async () => {
    await setup();
    const title = screen.getByRole('heading', { level: 1, name: t('settings.title') });
    expect(document.activeElement).toBe(title);
  });

  it('the nav has «Memory»: it focuses the memory heading and becomes current (M2-29 review)', async () => {
    const h = await setup({ facts: [fact(1, 'Має кота')] });
    const memory = screen.getByRole('button', { name: t('settings.nav.memory') });
    await h.user.click(memory);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.memory.title') }));
    expect(memory.getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: t('settings.nav.ai') }).hasAttribute('aria-current')).toBe(false);
    await h.user.click(screen.getByRole('button', { name: t('settings.nav.ai') }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2, name: t('settings.ai.title') }));
  });

  it('recommended tags on Haiku and Ollama, dated cost hints, Opus marked pricey', async () => {
    await setup();
    const card = (name: string) => radio(name).closest('label') as HTMLElement;
    expect(within(card('Claude Haiku')).getByText(t('preset.tag.recommended'))).toBeTruthy();
    expect(within(card('Ollama')).getByText(t('preset.tag.recommended'))).toBeTruthy();
    expect(within(card('Ollama')).getByText(t('preset.tag.free'))).toBeTruthy();
    expect(within(card('Claude Opus')).getByText(t('preset.tag.pricey'))).toBeTruthy();
    expect(within(card('Claude Opus')).getByText(/у 40 разів дорожче/u)).toBeTruthy();
    expect(within(card('Claude Haiku')).getByText(/ціни на 2026-12-01/u)).toBeTruthy();
  });

  it('a failed read shows an alert', async () => {
    const fake = fakeApi();
    fake.state.getFails = true;
    render(<SettingsApp settings={createSettings(fake.api, { locale: 'uk' })} translators={translators} />);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', t('settings.loadFailed'));
  });
});

describe('settings: provider', () => {
  it('picking a cloud preset sends it alone and shows its fixed model and the key field', async () => {
    const h = await setup();
    await h.user.click(radio('Claude Haiku'));
    expect(h.named('setAi')).toEqual([['setAi', { preset: 'haiku' }]]);
    expect(radio('Claude Haiku').checked).toBe(true);
    expect(screen.getByText('claude-haiku-5-5')).toBeTruthy();
    expect(keyField().type).toBe('password');
    expect(screen.getByText(t('settings.key.none'))).toBeTruthy();
  });

  it('without safeStorage the cloud presets are disabled with a visible reason', async () => {
    await setup({ view: makeView({ secrets: 'no-secrets' }) });
    expect(radio('Claude Haiku').disabled).toBe(true);
    expect(radio('Claude Opus').disabled).toBe(true);
    expect(radio('Ollama').disabled).toBe(false);
    expect(screen.getByText(t('settings.provider.cloudDisabled'))).toBeTruthy();
  });

  it('a stored cloud preset without safeStorage shows only a notice: no model, key or check rows; not drawn as active', async () => {
    await setup({ view: makeView({ preset: 'opus', secrets: 'no-secrets' }) });
    expect(screen.getByText(t('settings.provider.cloudUnavailable'))).toBeTruthy();
    expect(screen.queryByText('claude-opus-5-5')).toBeNull();
    expect(screen.queryByLabelText(t('settings.key.label'))).toBeNull();
    expect(screen.queryByRole('button', { name: t('settings.test.run') })).toBeNull();
    const card = radio('Claude Opus').closest('label') as HTMLElement;
    expect(card.className).toMatch(/cardDisabled/u);
  });

  it('the advanced cards are their own radio group with their own label', async () => {
    await setup();
    const groups = screen.getAllByRole('radiogroup');
    // The provider's two, and «General»'s language (LS-06).
    expect(groups).toHaveLength(3);
    expect(screen.getByRole('radiogroup', { name: t('settings.provider.title') })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: t('settings.provider.advancedGroup') })).toBeTruthy();
  });

  it('a locked keys file: the key row points to «Reset keys» instead of a field that would be refused', async () => {
    await setup({
      view: makeView({ preset: 'haiku', keysLocked: true }),
    });
    expect(screen.getByText(t('settings.key.lockedHint'))).toBeTruthy();
    expect(screen.queryByLabelText(t('settings.key.label'))).toBeNull();
    expect(screen.queryByRole('button', { name: t('settings.test.run') })).toBeNull();
  });

  it('the custom endpoint is saved with its address and model together; invalid shows the refusal', async () => {
    const h = await setup();
    await h.user.click(screen.getByText(t('settings.provider.advanced')));
    await h.user.click(radio('OpenAI-сумісний'));
    // Not sent yet: a custom preset without an address is not a valid setting.
    expect(h.named('setAi')).toEqual([]);
    h.state.setAiAnswer = { ok: false, code: 'invalid' };
    await h.user.type(screen.getByLabelText(t('settings.endpoint.desc.custom')), CUSTOM_URL);
    await h.user.type(screen.getByLabelText(t('settings.model.desc.custom')), ' my-model ');
    await h.user.click(saveOf(screen.getByLabelText(t('settings.model.desc.custom'))));
    expect(h.named('setAi')).toEqual([
      ['setAi', { preset: 'openai-compatible', model: 'my-model', baseUrl: CUSTOM_URL }],
    ]);
    expect(screen.getByText(t('settings.error.invalid'))).toBeTruthy();
  });

  it('Ollama: the loopback default address is prefilled; saving sends preset + model + address', async () => {
    const h = await setup({ view: makeView({ preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }) });
    expect(radio('Ollama').checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(t('settings.endpoint.desc.local')).value).toBe(
      'http://127.0.0.1:11434',
    );
    expect(screen.queryByLabelText(t('settings.key.label'))).toBeNull();
    await h.user.type(screen.getByLabelText(t('settings.model.desc.local')), 'qwen3:8b');
    await h.user.click(saveOf(screen.getByLabelText(t('settings.model.desc.local'))));
    expect(h.named('setAi').at(-1)).toEqual([
      'setAi',
      { preset: 'ollama', model: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434' },
    ]);
  });

  it('a saved connection keeps its form: the «saved» note and focus stay, the fields show the stored values', async () => {
    const h = await setup();
    await h.user.click(screen.getByText(t('settings.provider.advanced')));
    await h.user.click(radio('OpenAI-сумісний'));
    await h.user.type(screen.getByLabelText(t('settings.endpoint.desc.custom')), CUSTOM_URL);
    await h.user.type(screen.getByLabelText(t('settings.model.desc.custom')), 'my-model');
    const save = saveOf(screen.getByLabelText(t('settings.model.desc.custom')));
    await h.user.click(save);
    expect(h.state.view.preset).toBe('openai-compatible');
    const form = save.closest('form') as HTMLElement;
    expect(within(form).getByText(t('settings.saved'))).toBeTruthy();
    expect(save.isConnected).toBe(true);
    expect(document.activeElement).toBe(save);
    expect(screen.getByLabelText<HTMLInputElement>(t('settings.model.desc.custom')).value).toBe('my-model');
  });

  it('Save on an empty address is aria-disabled, not disabled: it keeps focus and sends nothing (M2-29 review)', async () => {
    const h = await setup();
    await h.user.click(screen.getByText(t('settings.provider.advanced')));
    await h.user.click(radio('OpenAI-сумісний'));
    const save = saveOf(screen.getByLabelText(t('settings.model.desc.custom')));
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(save).toHaveProperty('disabled', false);
    await h.user.click(save);
    expect(document.activeElement).toBe(save);
    expect(h.named('setAi')).toEqual([]);
  });
});

describe('settings: the key is write-only', () => {
  it('a pasted key is sent trimmed, the field is emptied, only «saved» comes back, the key is never in the page', async () => {
    const h = await setup({ view: makeView({ preset: 'haiku' }) });
    await h.user.click(keyField());
    await h.user.paste(`  ${FAKE_KEY}\n`);
    h.state.view = { ...h.state.view, keySaved: { haiku: true, opus: true, 'openai-compatible': false } };
    await h.user.click(saveOf(keyField()));
    expect(h.named('setKey')).toEqual([['setKey', { preset: 'haiku', key: FAKE_KEY }]]);
    expect(keyField().value).toBe('');
    expect(screen.getByText(t('settings.key.saved'))).toBeTruthy();
    expect(h.view.container.innerHTML).not.toContain(FAKE_KEY);
    expect(h.view.container.innerHTML).not.toContain(FAKE_KEY.slice(8, 20));
  });

  it.each([
    ['invalid', 'settings.key.result.invalid'],
    ['write-failed', 'settings.key.result.write-failed'],
    ['newer-file', 'settings.key.result.newer-file'],
  ] as const)('a refused key (%s) shows its reason and the field is still emptied', async (code, key) => {
    const h = await setup({ view: makeView({ preset: 'opus' }) });
    h.state.setKeyAnswer = { ok: false, code };
    await h.user.type(keyField(), 'nope');
    await h.user.keyboard('{Enter}');
    expect(screen.getByText(t(key))).toBeTruthy();
    expect(keyField().value).toBe('');
  });

  it('the custom key goes with the destination shown; stale-destination re-reads the view', async () => {
    const h = await setup({
      view: makeView({ preset: 'openai-compatible', baseUrl: CUSTOM_URL, keyDestination: CUSTOM_ORIGIN }),
    });
    expect(screen.getByText(t('settings.key.forDestination', { destination: CUSTOM_ORIGIN }))).toBeTruthy();
    h.state.setKeyAnswer = { ok: false, code: 'stale-destination' };
    const reads = h.named('getAi').length;
    await h.user.type(keyField(), FAKE_KEY);
    await h.user.keyboard('{Enter}');
    expect(h.named('setKey')).toEqual([
      ['setKey', { preset: 'openai-compatible', key: FAKE_KEY, destination: CUSTOM_ORIGIN }],
    ]);
    expect(screen.getByText(t('settings.key.result.stale-destination'))).toBeTruthy();
    expect(h.named('getAi').length).toBeGreaterThan(reads);
  });

  it('the custom key field waits for a saved address (nothing to bind the key to)', async () => {
    const h = await setup();
    await h.user.click(screen.getByText(t('settings.provider.advanced')));
    await h.user.click(radio('OpenAI-сумісний'));
    expect(screen.queryByLabelText(t('settings.key.label'))).toBeNull();
    expect(screen.getByText(t('settings.key.needEndpoint'))).toBeTruthy();
  });

  it('removing a saved key asks first; cancel sends nothing, confirm clears', async () => {
    const h = await setup({
      view: makeView({ preset: 'haiku', keySaved: { haiku: true, opus: true, 'openai-compatible': false } }),
    });
    const remove = screen.getByRole('button', { name: t('settings.key.clear') });
    await h.user.click(remove);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.key.clearConfirm.title') });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: t('settings.cancel') }));
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(remove);
    expect(h.named('clearKey')).toEqual([]);
    await h.user.click(remove);
    h.state.view = makeView({ preset: 'haiku' });
    await h.user.click(screen.getByRole('button', { name: t('settings.key.clearConfirm.confirm') }));
    expect(h.named('clearKey')).toEqual([['clearKey', 'haiku']]);
    // «Remove key» is gone with the key: focus goes to the key field.
    expect(screen.queryByRole('button', { name: t('settings.key.clear') })).toBeNull();
    expect(document.activeElement).toBe(keyField());
  });

  it('the opener is captured on the request: Esc returns focus to it even though the page turned inert', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай')] });
    const clear = screen.getByRole('button', { name: t('settings.memory.clear') });
    clear.focus();
    await h.user.keyboard('{Enter}');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.getByRole('alertdialog').parentElement?.className).toMatch(/backdrop/u);
    await h.user.keyboard('{Escape}');
    expect(document.activeElement).toBe(clear);
  });
});

describe('settings: reset keys (a keys file this version cannot use)', () => {
  it('shows only for a locked file; asks first; then resets and re-reads the view', async () => {
    const h = await setup({ view: makeView({ keysLocked: true }) });
    await h.user.click(screen.getByRole('button', { name: t('settings.keys.reset') }));
    expect(screen.getByRole('alertdialog', { name: t('settings.keys.resetConfirm.title') })).toBeTruthy();
    h.state.view = makeView();
    await h.user.click(screen.getByRole('button', { name: t('settings.keys.resetConfirm.confirm') }));
    expect(h.named('resetKeys')).toHaveLength(1);
    expect(screen.getByText(t('settings.keys.resetDone'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('settings.keys.reset') })).toBeNull();
    // The reset box is gone: focus lands on the provider heading.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.provider.title') }));
  });

  it('a failed reset says so', async () => {
    const h = await setup({ view: makeView({ keysLocked: true }) });
    h.state.resetAnswer = { ok: false, code: 'write-failed' };
    await h.user.click(screen.getByRole('button', { name: t('settings.keys.reset') }));
    await h.user.click(screen.getByRole('button', { name: t('settings.keys.resetConfirm.confirm') }));
    expect(screen.getByText(t('settings.keys.resetFailed'))).toBeTruthy();
  });

  it('a readable file shows no reset action', async () => {
    await setup();
    expect(screen.queryByRole('button', { name: t('settings.keys.reset') })).toBeNull();
  });
});

describe('settings: provider check', () => {
  it.each([
    [{ ok: true }, 'settings.test.ok'],
    [{ ok: false, code: 'auth' }, 'settings.test.code.auth'],
    [{ ok: false, code: 'local-down' }, 'settings.test.code.local-down'],
  ] as const satisfies readonly (readonly [ResponseOf<'ai:test'>, MessageKey])[])(
    '%j → its message',
    async (answer, key) => {
      const h = await setup({ view: makeView({ preset: 'haiku' }) });
      h.state.testAnswer = answer;
      await h.user.click(screen.getByRole('button', { name: t('settings.test.run') }));
      expect(screen.getByText(t(key))).toBeTruthy();
    },
  );

  it('the result is not colour alone: ✓ / ✗ beside the words, hidden from assistive tech (M2-29 review)', async () => {
    const h = await setup({ view: makeView({ preset: 'haiku' }) });
    h.state.testAnswer = { ok: false, code: 'offline' };
    await h.user.click(screen.getByRole('button', { name: t('settings.test.run') }));
    const line = screen.getByText(t('settings.test.code.offline'));
    expect(line.textContent).toBe(`✗ ${t('settings.test.code.offline')}`);
    expect(within(line).getByText('✗').getAttribute('aria-hidden')).toBe('true');
    expect(t('settings.test.code.offline')).not.toMatch(/[✓✗]/u);
  });

  it('Check keeps focus while it runs (aria-disabled, M2-29 review) and runs once', async () => {
    const h = await setup({ view: makeView({ preset: 'haiku' }) });
    let answer: (() => void) | undefined;
    h.api.testProvider = () =>
      new Promise((resolve) => {
        answer = () => {
          resolve({ ok: true, data: { ok: true } });
        };
      });
    const check = screen.getByRole('button', { name: t('settings.test.run') });
    await h.user.click(check);
    const running = screen.getByRole('button', { name: t('settings.test.running') });
    expect(running.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(running);
    await h.user.click(running);
    await act(async () => {
      answer?.();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('settings.test.run') }));
  });
});

describe('settings: daily limit', () => {
  it(`refuses a limit under DAILY_BUDGET_MIN without asking main; a valid one is saved`, async () => {
    const h = await setup();
    const field = screen.getByLabelText<HTMLInputElement>(/Перевіряється перед кожним запитом/u);
    expect(field.min).toBe(String(DAILY_BUDGET_MIN));
    await h.user.clear(field);
    await h.user.type(field, String(DAILY_BUDGET_MIN - 1));
    await h.user.keyboard('{Enter}');
    expect(h.named('setAi')).toEqual([]);
    expect(screen.getByText(/^Не менше/u)).toBeTruthy();
    await h.user.clear(field);
    await h.user.type(field, '120000');
    await h.user.keyboard('{Enter}');
    expect(h.named('setAi')).toEqual([['setAi', { dailyTokenBudget: 120_000 }]]);
    expect(screen.getByText(t('settings.saved'))).toBeTruthy();
    // A new value clears the old answer.
    await h.user.type(field, '0');
    expect(screen.queryByText(t('settings.saved'))).toBeNull();
  });

  it('Save is off while a limit is being saved (no double submit)', async () => {
    const h = await setup();
    const field = screen.getByLabelText<HTMLInputElement>(/Перевіряється перед кожним запитом/u);
    let answer: (() => void) | undefined;
    const setAi = h.api.setAi.bind(h.api);
    h.api.setAi = (change) =>
      new Promise((resolve) => {
        answer = () => {
          void setAi(change).then(resolve);
        };
      });
    await h.user.clear(field);
    await h.user.type(field, '120000');
    await h.user.keyboard('{Enter}');
    const save = saveOf(field);
    // aria-disabled, not disabled (M2-29 review): a focused Save keeps focus while it saves.
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(save).toHaveProperty('disabled', false);
    await h.user.keyboard('{Enter}');
    await h.user.click(save);
    expect(document.activeElement).toBe(save);
    await act(async () => {
      answer?.();
      await Promise.resolve();
    });
    expect(h.named('setAi')).toHaveLength(1);
    expect(save.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(save);
  });
});

describe('settings: usage', () => {
  it('today against the limit (a meter), the month, cost and requests', async () => {
    await setup();
    const meter = screen.getByRole('meter', { name: t('settings.usage.today') });
    expect(meter.getAttribute('aria-valuenow')).toBe('12345');
    expect(meter.getAttribute('aria-valuemax')).toBe('500000');
    expect(screen.getAllByText(/12\s345 з 500\s000 токенів/u).length).toBeGreaterThan(0);
    expect(screen.getByText(/234\s567 токенів/u)).toBeTruthy();
    expect(screen.getByText(/42 запити/u)).toBeTruthy();
    expect(screen.getByText(/3 запити/u)).toBeTruthy();
  });

  it('the measured cost per message, once main has it, also replaces the selected cloud card hint', async () => {
    await setup({
      view: makeView({ preset: 'haiku' }),
      usage: makeUsage({ perMessage: { costMicroUsd: 600, messages: MEASURED_HINT_MIN_MESSAGES + 1 } }),
    });
    const measured = screen.getAllByText(/^виміряно: ≈ 0,0006\s\$ за повідомлення \(21 відповідь\)$/u);
    expect(measured).toHaveLength(2);
    const card = radio('Claude Haiku').closest('label') as HTMLElement;
    expect(within(card).queryByText(/0,0005/u)).toBeNull();
  });

  it('unavailable usage says so', async () => {
    await setup({ usage: { kind: 'unavailable' } });
    expect(screen.getByText(t('settings.usage.unavailable'))).toBeTruthy();
  });

  it('billing and Ollama links go through app:open-link; their names say they open in the browser', async () => {
    const h = await setup();
    const billing = screen.getByRole('button', {
      name: t('settings.link.external', { label: t('settings.billing.link') }),
    });
    expect(within(billing).getByText('↗').getAttribute('aria-hidden')).toBe('true');
    await h.user.click(billing);
    expect(h.named('openLink')).toEqual([['openLink', 'https://platform.claude.com/settings/billing']]);
    expect(
      screen.getByRole('button', { name: t('settings.link.external', { label: t('settings.ollama.link') }) }),
    ).toBeTruthy();
  });

  it('cost and requests are one sentence per period (one plural key)', async () => {
    await setup();
    expect(screen.getByText(/^≈ \S.* · 42 запити$/u)).toBeTruthy();
  });
});

describe('settings: memory editor', () => {
  it('lists facts with who saved them and the count against the cap (plural forms)', async () => {
    await setup({ facts: [fact(3, 'Любить зелений чай'), fact(2, 'Працює ночами', 'user'), fact(1, 'Має кота')] });
    expect(screen.getByText(`3 факти з ${String(MEMORY_FACTS.storedMax)}`)).toBeTruthy();
    const list = screen.getByRole('list', { name: t('settings.memory.list') });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getAllByText(t('settings.memory.source.model'))).toHaveLength(2);
    expect(within(list).getByText(t('settings.memory.source.user'))).toBeTruthy();
    cleanup();
    await setup({ facts: [fact(1, 'Має кота')] });
    expect(screen.getByText(`1 факт із ${String(MEMORY_FACTS.storedMax)}`)).toBeTruthy();
  });

  it('a full memory says so (remember_fact refuses, no eviction)', async () => {
    await setup({ facts: Array.from({ length: MEMORY_FACTS.storedMax }, (_, i) => fact(i + 1, `Факт ${String(i)}`)) });
    expect(screen.getByText(t('settings.memory.full'))).toBeTruthy();
    expect(
      screen.getByText(`${String(MEMORY_FACTS.storedMax)} фактів з ${String(MEMORY_FACTS.storedMax)}`),
    ).toBeTruthy();
  });

  it('edit sends the new text; a refused edit (secret) shows why and keeps the field open', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай')] });
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.edit') }));
    const field = screen.getByLabelText<HTMLTextAreaElement>(t('settings.memory.editLabel'));
    expect(document.activeElement).toBe(field);
    h.state.updateAnswer = { ok: false, code: 'secret' };
    await h.user.clear(field);
    await h.user.type(field, 'мій ключ abc');
    await h.user.click(saveOf(screen.getByLabelText(t('settings.memory.editLabel'))));
    expect(h.named('updateMemory')).toEqual([['updateMemory', 3, 'мій ключ abc']]);
    // The refusal sits in the row's form and describes the field, which is marked invalid (M2-29 review).
    const edited = screen.getByLabelText(t('settings.memory.editLabel'));
    const why = screen.getByText(t('settings.memory.result.secret'));
    expect(edited.closest('form')?.contains(why)).toBe(true);
    expect(edited.getAttribute('aria-invalid')).toBe('true');
    expect(edited.getAttribute('aria-describedby')).toBe(why.id);
    h.state.updateAnswer = { ok: true };
    h.state.facts = [{ ...fact(3, 'Любить зелений чай', 'user'), updatedAt: 9 }];
    await h.user.clear(screen.getByLabelText(t('settings.memory.editLabel')));
    await h.user.type(screen.getByLabelText(t('settings.memory.editLabel')), 'Любить зелений чай');
    await h.user.click(saveOf(screen.getByLabelText(t('settings.memory.editLabel'))));
    expect(screen.getByText('Любить зелений чай')).toBeTruthy();
    expect(screen.queryByLabelText(t('settings.memory.editLabel'))).toBeNull();
  });

  it('delete asks first; confirmed → the fact goes and focus moves to the next row, then the heading', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай'), fact(2, 'Має кота')] });
    const deletes = () => screen.getAllByRole('button', { name: t('settings.memory.delete') });
    // Named «Delete», described by the fact (the full text is not in the name).
    expect(deletes()[0]?.getAttribute('aria-describedby')).toBe(screen.getByText('Любить чай').id);
    await h.user.click(deletes()[0] as HTMLElement);
    const dialog = screen.getByRole('alertdialog', { name: t('settings.memory.deleteConfirm.title') });
    expect(dialog.textContent).toContain('Любить чай');
    await h.user.keyboard('{Escape}');
    expect(h.named('deleteMemory')).toEqual([]);
    await h.user.click(deletes()[0] as HTMLElement);
    await h.user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: t('settings.memory.deleteConfirm.confirm') }),
    );
    expect(h.named('deleteMemory')).toEqual([['deleteMemory', 3]]);
    expect(screen.queryByText('Любить чай')).toBeNull();
    expect(document.activeElement).toBe(deletes()[0]);
    await h.user.click(deletes()[0] as HTMLElement);
    await h.user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: t('settings.memory.deleteConfirm.confirm') }),
    );
    expect(screen.getByText(t('settings.memory.empty'))).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.memory.title') }));
  });

  it('a refresh while a fact is being edited keeps the draft', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай')] });
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.edit') }));
    const field = screen.getByLabelText<HTMLTextAreaElement>(t('settings.memory.editLabel'));
    await h.user.type(field, ' і каву');
    // The chat touched the same fact meanwhile (a new stamp).
    h.state.facts = [{ ...fact(3, 'Любить чай'), updatedAt: 99 }];
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(screen.getByLabelText<HTMLTextAreaElement>(t('settings.memory.editLabel')).value).toBe('Любить чай і каву');
  });

  it('clear all asks first (focus trapped, Esc cancels); confirmed → cleared with the count', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай'), fact(2, 'Має кота')] });
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.clear') }));
    const dialog = screen.getByRole('alertdialog', { name: t('settings.memory.clearConfirm.title') });
    const [cancel, confirm] = within(dialog).getAllByRole('button');
    expect(document.activeElement).toBe(cancel);
    await h.user.tab();
    expect(document.activeElement).toBe(confirm);
    await h.user.tab();
    expect(document.activeElement).toBe(cancel);
    await h.user.keyboard('{Escape}');
    expect(h.named('clearMemory')).toEqual([]);
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.clear') }));
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.clearConfirm.confirm') }));
    expect(h.named('clearMemory')).toHaveLength(1);
    expect(screen.getByText('Видалено 2 факти.')).toBeTruthy();
    expect(screen.getByText(t('settings.memory.empty'))).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.memory.title') }));
  });

  it('a clear the DB refused shows not-stored and keeps the facts', async () => {
    const h = await setup({ facts: [fact(3, 'Любить чай')] });
    h.state.clearAnswer = { ok: false, code: 'not-stored' };
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.clear') }));
    await h.user.click(screen.getByRole('button', { name: t('settings.memory.clearConfirm.confirm') }));
    expect(screen.getByText(t('settings.memory.result.not-stored'))).toBeTruthy();
    expect(screen.getByText('Любить чай')).toBeTruthy();
  });

  it('an older answer that arrives after a newer one is dropped (per slice)', async () => {
    const h = await setup({ facts: [fact(1, 'Старий')] });
    h.holdAnswers(true);
    const focus = async () => {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
      });
    };
    h.state.facts = [fact(1, 'Перший')];
    await focus();
    h.state.facts = [fact(1, 'Другий')];
    await focus();
    const [first, second] = h.held.filter((_, i) => i % 2 === 1);
    // Usage and memory each sent twice; the memory answers come second in each pair.
    await act(async () => {
      second?.release();
      await Promise.resolve();
    });
    expect(screen.getByText('Другий')).toBeTruthy();
    await act(async () => {
      first?.release();
      await Promise.resolve();
    });
    expect(screen.getByText('Другий')).toBeTruthy();
    expect(screen.queryByText('Перший')).toBeNull();
  });

  it('settings:show-section memory focuses the memory heading (the chat «Open memory»)', async () => {
    const h = await setup({ facts: [fact(1, 'Має кота')] });
    act(() => {
      h.showSection('memory');
    });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.memory.title') }));
  });

  it('a show-section that arrives before the page has loaded is applied once the memory is shown', async () => {
    const fake = fakeApi({ facts: [fact(1, 'Має кота')] });
    const settings = createSettings(fake.api, { locale: 'uk' });
    fake.showSection('memory');
    render(<SettingsApp settings={settings} translators={translators} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: t('settings.memory.title') }));
  });

  it('window focus re-reads the usage and the memory (a chat turn may have changed them)', async () => {
    const h = await setup();
    const before = h.named('listMemory').length;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(h.named('listMemory').length).toBeGreaterThan(before);
  });
});

describe('settings: «General», the interface language (language switch LS-06, D-61)', () => {
  const en = createTranslator('en');
  const group = (tr = t): HTMLElement => screen.getByRole('radiogroup', { name: tr('settings.language.label') });

  it('is the first section, shown before the AI view loads, with the current locale checked', () => {
    const fake = fakeApi();
    fake.state.getFails = true;
    render(<SettingsApp settings={createSettings(fake.api, { locale: 'uk' })} translators={translators} />);
    const nav = screen.getByRole('navigation', { name: t('settings.nav') });
    expect(within(nav).getAllByRole('button')[0]?.textContent).toBe(t('settings.nav.general'));
    expect(screen.getByRole('heading', { level: 2, name: t('settings.general.title') })).toBeTruthy();
    const options = within(group()).getAllByRole<HTMLInputElement>('radio');
    expect(options.map((o) => [o.closest('label')?.textContent, o.checked])).toEqual([
      ['Українська', true],
      ['English', false],
    ]);
    expect(group().getAttribute('aria-describedby')).toBe(
      screen.getByText(t('settings.language.hint')).getAttribute('id'),
    );
  });

  it('each option is named in its own language (endonym + lang)', async () => {
    await setup();
    expect(radio('Українська').closest('label')?.getAttribute('lang')).toBe('uk');
    expect(radio('English').closest('label')?.getAttribute('lang')).toBe('en');
  });

  it('choosing English calls setLocale(en) and the whole page switches to English', async () => {
    const h = await setup();
    await h.user.click(radio('English'));
    expect(h.named('setLocale')).toEqual([['setLocale', 'en']]);
    expect(group(en)).toBeTruthy();
    expect(radio('English').checked).toBe(true);
    expect(screen.getByRole('button', { name: en('settings.nav.ai') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('settings.nav.ai') })).toBeNull();
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe(en('settings.title'));
  });

  it('the arrow keys move and select; focus stays on the checked radio after the switch', async () => {
    const h = await setup();
    radio('Українська').focus();
    await h.user.keyboard('{ArrowRight}');
    expect(h.named('setLocale')).toEqual([['setLocale', 'en']]);
    expect(radio('English').checked).toBe(true);
    expect(document.activeElement).toBe(radio('English'));
    await h.user.keyboard('{ArrowLeft}');
    expect(h.named('setLocale').at(-1)).toEqual(['setLocale', 'uk']);
    expect(radio('Українська').checked).toBe(true);
    expect(document.activeElement).toBe(radio('Українська'));
  });

  it('after a failed locale read (page fell back to uk, main is en) choosing «Українська» still asks main', async () => {
    const fake = fakeApi();
    fake.state.locale = 'en';
    render(<SettingsApp settings={createSettings(fake.api, { locale: 'uk' })} translators={translators} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(radio('Українська').checked).toBe(true);
    await userEvent.setup().click(radio('Українська'));
    expect(fake.calls.filter(([name]) => name === 'setLocale')).toEqual([['setLocale', 'uk']]);
    expect(fake.state.locale).toBe('uk');
    expect(radio('Українська').checked).toBe(true);
    expect(document.documentElement.lang).toBe('uk');
  });

  it('a refused switch keeps the language and says why', async () => {
    const h = await setup();
    h.state.setLocaleFails = true;
    await h.user.click(radio('English'));
    expect(radio('Українська').checked).toBe(true);
    expect(screen.getByText(t('settings.error.rate'))).toBeTruthy();
  });
});
