// The settings page's state (plan M2-23, rules/ui.md): what main answered last — the AI view, the usage, the memory
// facts — in a Zustand vanilla store, and the actions that call the typed preload API (`window.pixmates.settings`).
// Main decides everything (normalising a change, binding a key to its endpoint, the budget floor, what a fact may
// say); the page only shows the answers. Every action resolves to an outcome the component turns into a message:
// a code from main, `rate-limited`, or `failed` (an IPC refusal or a rejected promise). Keys go one way: `setKey`
// sends the pasted key (trimmed here too) and gets back a code, never the key.
// Answers can arrive out of order (a focus refresh racing a save): each slice (AI view, usage, memory) counts its
// requests and keeps only the answer to the latest one (M2-23 review).
// `settings:show-section` (the chat's «Open memory») is subscribed here, before the page renders, and kept as a
// request the page acts on once the section exists.
// «Dev companion» (M4-19): main's `DevView`, from `dev:get`, every dev write's answer and the `dev:status` pushes,
// applied in arrival order (main sends them on one channel, each is main's state when sent); a `dev:get` answer counts
// as a request of the `dev` slice, so one that lands after a newer push or write answer is dropped (M4-24). The token
// never reaches
// the page: snippets come masked, and «Copy» asks main to write the real one to the clipboard. A repo pick answers the
// resolved slug only; main stores it on `dev:confirm-repo` after the user confirmed what the page showed.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { Locale } from '../../i18n/translator.ts';
import type {
  DevChange,
  DevSnippet,
  IpcResult,
  KeyedPreset,
  ResponseOf,
  SettingsApi,
  SettingsSection,
} from '../../shared/ipc.ts';

export type AiView = ResponseOf<'ai:get'>;
export type AiChange = Parameters<SettingsApi['setAi']>[0];
export type Usage = ResponseOf<'ai:usage'>;
export type MemoryFact = ResponseOf<'memory:list'>['facts'][number];
export type DevView = ResponseOf<'dev:get'>;
export type DevRepo = Extract<ResponseOf<'dev:pick-repo'>, { ok: true }>['repo'];

/** Why a call got no answer of its own: main's rate limit, or anything else (refused, rejected). */
export type CallFailure = 'rate-limited' | 'failed';

type Code<K extends keyof SettingsApi> =
  Awaited<ReturnType<SettingsApi[K]>> extends IpcResult<infer R>
    ? R extends { ok: false; code: infer C }
      ? C
      : never
    : never;

export type SaveOutcome = 'ok' | Code<'setAi'> | CallFailure;
export type KeyOutcome = 'ok' | Code<'setKey'> | 'needs-endpoint' | CallFailure;
export type ClearKeyOutcome = 'ok' | Code<'clearKey'> | CallFailure;
export type ResetOutcome = 'ok' | Code<'resetKeys'> | CallFailure;
export type TestOutcome = 'ok' | Code<'testProvider'> | CallFailure;
export type FactOutcome = 'ok' | Code<'updateMemory'> | CallFailure;
export type DevOutcome = 'ok' | CallFailure;
export type CopyOutcome = 'ok' | Code<'copySnippet'> | CallFailure;
export type RotateOutcome = 'ok' | Code<'rotateToken'> | CallFailure;
export type PickOutcome =
  { readonly kind: 'ok'; readonly repo: DevRepo } | { readonly kind: Code<'pickRepo'> | CallFailure };
export type ConfirmRepoOutcome = 'ok' | Code<'confirmRepo'> | CallFailure;
export type WithdrawOutcome = 'ok' | 'gone' | CallFailure;
export type ClearMemoryOutcome =
  { readonly kind: 'ok'; readonly deleted: number } | { readonly kind: 'not-stored' | CallFailure };

export interface SettingsView {
  /** `loading` until the first `ai:get` answered; `failed` when it could not be read. */
  readonly ai:
    { readonly kind: 'loading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly view: AiView };
  /** Undefined until read (or when the read failed). */
  readonly usage: Usage | undefined;
  /** Undefined until read (or when the read failed). */
  readonly facts: readonly MemoryFact[] | undefined;
  /** The «Dev companion» section: `loading` until the first `dev:get` answered; `failed` when it could not be read. */
  readonly dev:
    { readonly kind: 'loading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly view: DevView };
  /** The latest «show this section» from main; `seq` grows per request, so the same section can be asked again. */
  readonly showSection: { readonly section: SettingsSection; readonly seq: number } | undefined;
  /** The interface language main uses now (D-61): read before the page mounts, then each `setLocale` answer. */
  readonly locale: Locale;
}

export interface SettingsActions {
  /** Reads the AI view, the usage and the memory. */
  load(): Promise<void>;
  /** Reads the usage and the memory again (the window got focus: the chat may have changed them). */
  refresh(): Promise<void>;
  /** The page's own «show this section» (the nav), through the same path as main's `settings:show-section`. */
  showSection(section: SettingsSection): void;
  /** Switches the interface language; the page re-renders in main's answer (the locale now current). */
  setLocale(locale: Locale): Promise<'ok' | CallFailure>;
  setAi(change: AiChange): Promise<SaveOutcome>;
  /** Saves a pasted key for the preset's slot; the custom endpoint's key goes with the destination the page shows. */
  setKey(preset: KeyedPreset, pasted: string): Promise<KeyOutcome>;
  clearKey(preset: KeyedPreset): Promise<ClearKeyOutcome>;
  resetKeys(): Promise<ResetOutcome>;
  test(): Promise<TestOutcome>;
  updateFact(id: number, text: string): Promise<FactOutcome>;
  deleteFact(id: number): Promise<'ok' | 'gone' | CallFailure>;
  clearMemory(): Promise<ClearMemoryOutcome>;
  openLink(url: string): void;
  // Dev companion (M4-19): each write answers main's new view, which the store applies.
  setDev(change: DevChange): Promise<DevOutcome>;
  /** Main writes the real snippet (token included) to the clipboard; nothing of it comes back. */
  copySnippet(snippet: DevSnippet): Promise<CopyOutcome>;
  rotateToken(): Promise<RotateOutcome>;
  newPort(): Promise<DevOutcome>;
  /** Opens main's folder dialog; answers the resolved repo to show for confirmation (nothing stored yet). */
  pickRepo(): Promise<PickOutcome>;
  /** The user confirmed the repo shown: main stores the pick it holds. */
  confirmRepo(): Promise<ConfirmRepoOutcome>;
  clearRepo(): Promise<DevOutcome>;
  checkGh(): Promise<DevOutcome>;
  /** «Перевірити з'єднання» (M4b): main re-reads the Claude Code connection file; the view's `claudeCode.file` says. */
  checkConnection(): Promise<DevOutcome>;
  /** `gone`: it was no longer ready (taken or expired meanwhile); the view is read again. */
  withdrawHandoff(id: number): Promise<WithdrawOutcome>;
}

export interface Settings {
  readonly store: StoreApi<SettingsView>;
  readonly actions: SettingsActions;
}

const failure = (result: { ok: false; code: string } | undefined): CallFailure =>
  result?.code === 'rate-limited' ? 'rate-limited' : 'failed';

/** Awaits an invoke; a rejected promise counts as an IPC failure. */
async function call<T>(promise: Promise<IpcResult<T>>): Promise<IpcResult<T> | undefined> {
  try {
    return await promise;
  } catch {
    return undefined;
  }
}

export function createSettings(api: SettingsApi, initial: { readonly locale: Locale }): Settings {
  const store = createStore<SettingsView>(() => ({
    locale: initial.locale,
    ai: { kind: 'loading' },
    usage: undefined,
    facts: undefined,
    dev: { kind: 'loading' },
    showSection: undefined,
  }));
  const show = (section: SettingsSection): void => {
    store.setState({ showSection: { section, seq: (store.getState().showSection?.seq ?? 0) + 1 } });
  };
  api.onShowSection(({ section }) => {
    show(section);
  });
  /** Per-slice request counters: an answer is applied only if no later request of its slice was sent. */
  const latest = { ai: 0, usage: 0, memory: 0, dev: 0, locale: 0 };
  /** Main's newest dev view (a push or a write's answer): any `dev:get` still in flight is older, so it is dropped. */
  const devReady = (view: DevView): void => {
    latest.dev += 1;
    store.setState({ dev: { kind: 'ready', view } });
  };
  api.onDevStatus(devReady);

  const ticket = (slice: keyof typeof latest): (() => boolean) => {
    latest[slice] += 1;
    const mine = latest[slice];
    return () => latest[slice] === mine;
  };

  const readAi = async (): Promise<void> => {
    const current = ticket('ai');
    const result = await call(api.getAi());
    if (!current()) return;
    if (result?.ok === true) store.setState({ ai: { kind: 'ready', view: result.data } });
    else if (store.getState().ai.kind === 'loading') store.setState({ ai: { kind: 'failed' } });
  };
  const readUsage = async (): Promise<void> => {
    const current = ticket('usage');
    const result = await call(api.usage());
    if (current() && result?.ok === true) store.setState({ usage: result.data });
  };
  const readMemory = async (): Promise<void> => {
    const current = ticket('memory');
    const result = await call(api.listMemory());
    if (current() && result?.ok === true) store.setState({ facts: result.data.facts });
  };
  const readDev = async (): Promise<void> => {
    const current = ticket('dev');
    const result = await call(api.getDev());
    if (!current()) return;
    if (result?.ok === true) store.setState({ dev: { kind: 'ready', view: result.data } });
    else if (store.getState().dev.kind === 'loading') store.setState({ dev: { kind: 'failed' } });
  };
  /** A dev write that answers the new view. */
  const devWrite = async (promise: Promise<IpcResult<DevView>>): Promise<DevOutcome> => {
    const result = await call(promise);
    if (result?.ok !== true) return failure(result);
    devReady(result.data);
    return 'ok';
  };
  const view = (): AiView | undefined => {
    const { ai } = store.getState();
    return ai.kind === 'ready' ? ai.view : undefined;
  };

  const actions: SettingsActions = {
    async load() {
      await Promise.all([readAi(), readUsage(), readMemory(), readDev()]);
    },
    async refresh() {
      await Promise.all([readUsage(), readMemory()]);
    },
    showSection: show,
    async setLocale(locale) {
      const current = ticket('locale');
      const result = await call(api.setLocale(locale));
      if (result?.ok !== true) return failure(result);
      if (current()) store.setState({ locale: result.data.locale });
      return 'ok';
    },
    async setAi(change) {
      const current = ticket('ai');
      const result = await call(api.setAi(change));
      if (result?.ok !== true) return failure(result);
      if (!result.data.ok) return result.data.code;
      // A later read or save of the view answered meanwhile: that one is newer.
      if (current()) store.setState({ ai: { kind: 'ready', view: result.data.view } });
      // A new budget changes the meter's limit.
      if (change.dailyTokenBudget !== undefined) await readUsage();
      return 'ok';
    },
    async setKey(preset, pasted) {
      const key = pasted.trim();
      let request: Parameters<SettingsApi['setKey']>[0];
      if (preset === 'openai-compatible') {
        const destination = view()?.keyDestination ?? null;
        if (destination === null) return 'needs-endpoint';
        request = { preset, key, destination };
      } else {
        request = { preset, key };
      }
      const result = await call(api.setKey(request));
      if (result?.ok !== true) return failure(result);
      // Saved or not, the view's «saved» flags and the endpoint may have moved (`stale-destination`): read it again.
      await readAi();
      return result.data.ok ? 'ok' : result.data.code;
    },
    async clearKey(preset) {
      const result = await call(api.clearKey(preset));
      if (result?.ok !== true) return failure(result);
      await readAi();
      return result.data.ok ? 'ok' : result.data.code;
    },
    async resetKeys() {
      const result = await call(api.resetKeys());
      if (result?.ok !== true) return failure(result);
      await readAi();
      return result.data.ok ? 'ok' : result.data.code;
    },
    async test() {
      const result = await call(api.testProvider());
      if (result?.ok !== true) return failure(result);
      return result.data.ok ? 'ok' : result.data.code;
    },
    async updateFact(id, text) {
      const result = await call(api.updateMemory(id, text));
      if (result?.ok !== true) return failure(result);
      await readMemory();
      return result.data.ok ? 'ok' : result.data.code;
    },
    async deleteFact(id) {
      const result = await call(api.deleteMemory(id));
      if (result?.ok !== true) return failure(result);
      await readMemory();
      return result.data.deleted ? 'ok' : 'gone';
    },
    async clearMemory() {
      const result = await call(api.clearMemory());
      if (result?.ok !== true) return { kind: failure(result) };
      await readMemory();
      return result.data.ok ? { kind: 'ok', deleted: result.data.deleted } : { kind: 'not-stored' };
    },
    openLink(url) {
      api.openLink(url);
    },
    setDev: (change) => devWrite(api.setDev(change)),
    async copySnippet(snippet) {
      const result = await call(api.copySnippet(snippet));
      if (result?.ok !== true) return failure(result);
      return result.data.ok ? 'ok' : result.data.code;
    },
    async rotateToken() {
      const result = await call(api.rotateToken());
      if (result?.ok !== true) return failure(result);
      if (!result.data.ok) return result.data.code;
      devReady(result.data.view);
      return 'ok';
    },
    newPort: () => devWrite(api.newPort()),
    async pickRepo() {
      const result = await call(api.pickRepo());
      if (result?.ok !== true) return { kind: failure(result) };
      return result.data.ok ? { kind: 'ok', repo: result.data.repo } : { kind: result.data.code };
    },
    async confirmRepo() {
      const result = await call(api.confirmRepo());
      if (result?.ok !== true) return failure(result);
      if (!result.data.ok) return result.data.code;
      devReady(result.data.view);
      return 'ok';
    },
    clearRepo: () => devWrite(api.clearRepo()),
    checkGh: () => devWrite(api.checkGh()),
    checkConnection: () => devWrite(api.checkConnection()),
    async withdrawHandoff(id) {
      const result = await call(api.withdrawHandoff(id));
      if (result?.ok !== true) return failure(result);
      // Withdrawn or not (taken / expired meanwhile), main's view is read again rather than patched here.
      await readDev();
      return result.data.withdrawn ? 'ok' : 'gone';
    },
  };
  return { store, actions };
}
