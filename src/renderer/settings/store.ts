// The settings page's state (plan M2-23, rules/ui.md): what main answered last — the AI view, the usage, the memory
// facts — in a Zustand vanilla store, and the actions that call the typed preload API (`window.pixmates.settings`).
// Main decides everything (normalising a change, binding a key to its endpoint, the budget floor, what a fact may
// say); the page only shows the answers. Every action resolves to an outcome the component turns into a message:
// a code from main, `rate-limited`, or `failed` (an IPC refusal or a rejected promise). Keys go one way: `setKey`
// sends the pasted key (trimmed here too) and gets back a code, never the key.
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { IpcResult, KeyedPreset, ResponseOf, SettingsApi } from '../../shared/ipc.ts';

export type AiView = ResponseOf<'ai:get'>;
export type AiChange = Parameters<SettingsApi['setAi']>[0];
export type Usage = ResponseOf<'ai:usage'>;
export type MemoryFact = ResponseOf<'memory:list'>['facts'][number];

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
}

export interface SettingsActions {
  /** Reads the AI view, the usage and the memory. */
  load(): Promise<void>;
  /** Reads the usage and the memory again (the window got focus: the chat may have changed them). */
  refresh(): Promise<void>;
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

export function createSettings(api: SettingsApi): Settings {
  const store = createStore<SettingsView>(() => ({ ai: { kind: 'loading' }, usage: undefined, facts: undefined }));

  const readAi = async (): Promise<void> => {
    const result = await call(api.getAi());
    if (result?.ok === true) store.setState({ ai: { kind: 'ready', view: result.data } });
    else if (store.getState().ai.kind === 'loading') store.setState({ ai: { kind: 'failed' } });
  };
  const readUsage = async (): Promise<void> => {
    const result = await call(api.usage());
    if (result?.ok === true) store.setState({ usage: result.data });
  };
  const readMemory = async (): Promise<void> => {
    const result = await call(api.listMemory());
    if (result?.ok === true) store.setState({ facts: result.data.facts });
  };
  const view = (): AiView | undefined => {
    const { ai } = store.getState();
    return ai.kind === 'ready' ? ai.view : undefined;
  };

  const actions: SettingsActions = {
    async load() {
      await Promise.all([readAi(), readUsage(), readMemory()]);
    },
    async refresh() {
      await Promise.all([readUsage(), readMemory()]);
    },
    async setAi(change) {
      const result = await call(api.setAi(change));
      if (result?.ok !== true) return failure(result);
      if (!result.data.ok) return result.data.code;
      store.setState({ ai: { kind: 'ready', view: result.data.view } });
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
  };
  return { store, actions };
}
