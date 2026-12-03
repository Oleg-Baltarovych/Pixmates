// The settings window's AI channels in main (plan M2-17; the UI is M2-23). The router has already checked that the
// sender is the settings window's page and parsed the payload against `shared/ipc.ts`; these handlers only act.
// Keys (M2-10/11 review): the renderer learns `state()` and `hasKey(preset)` for the current destination, nothing
// more. The secrets slice given here has no `getKey` (by type), so no channel can read a key; `ai:set-key` receives
// the pasted key already trimmed and checked with `apiKeySchema` and answers a `SetKeyResult` (or `stale-destination`)
// only. The custom endpoint's key names the destination the user saw; it is stored only while that is still the stored
// custom endpoint (M2-17 review).
// `ai:set` (M2-17 review) merges the change into the stored settings and normalises the result for its preset
// (`applyAiChange`) and tells the chat (`changed`: `chat:state` again, a held request whose target moved ends);
// `memory:clear` is one DB statement.
// `ai:test` checks main's own preconditions, then the injected `probe` (the chat turns' worker probe, M2-18: one
// free request through `probeProvider` in the AI worker).
// M2-23: `ai:reset-keys` (the page confirms first) recovers a keys file this version cannot use (`keysLocked`);
// `memory:update` edits a fact (secret-like text refused as `remember_fact` does; the fact becomes the user's);
// `ai:usage.perMessage` = this month's cost ÷ this month's model replies, once `MEASURED_HINT_MIN_MESSAGES` exist (all
// providers together: the messages table has no provider column).
import { AI_TEST_RATE, MEASURED_HINT_MIN_MESSAGES, MEMORY_FACTS, SETTINGS_WRITE_RATE } from '../../content/ai.ts';
import { PROVIDER_PRESETS } from '../../content/providers.ts';
import { localDay, localDayStart, localMonthStart } from '../../core/clock.ts';
import { looksLikeSecret } from './tools.ts';
import { destinationOf, isLoopbackDestination } from '../../shared/ai-worker.ts';
import { CHANNEL, type AiSettingsChange, type ResponseOf, type UsageTally } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';
import type { Db, UsageRow } from '../storage/db.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';

/** What settings may do with secrets: never `getKey`. */
export type SettingsSecrets = Pick<SecretsStore, 'state' | 'hasKey' | 'setKey' | 'clearKey' | 'locked' | 'reset'>;

export interface AiSettingsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  readonly secrets: SettingsSecrets;
  readonly db: Pick<
    Db,
    'loadMemoryFacts' | 'updateMemoryFact' | 'deleteMemoryFact' | 'clearMemoryFacts' | 'loadUsage' | 'countReplies'
  >;
  /** Wall clock (ms) and the local time zone, for the usage days. */
  readonly now: () => number;
  readonly tzOffsetMin: () => number;
  /** Monotonic clock for the rate gates. */
  readonly clock: () => number;
  /** The provider check with a free request (`ChatTurns.probe`: the worker's `probeProvider`). */
  readonly probe: () => Promise<ResponseOf<'ai:test'>>;
  /** A change was written (`ChatTurns.settingsChanged`): the bubble's state, a request held for the disclosure. */
  readonly changed: () => void;
}

type AiSettings = Settings['ai'];

/** The stored custom endpoint's destination (its key is bound to it); undefined for any other preset. */
const customDestination = (ai: AiSettings): string | undefined =>
  ai.preset === 'openai-compatible' && ai.baseUrl !== null ? destinationOf(ai.baseUrl) : undefined;

/**
 * The stored AI settings after `change`, normalised for the preset, or undefined when the result is not a valid
 * combination (`ai:set` answers `invalid`, nothing is written). A budget-only change touches nothing else.
 * - A new preset starts from its defaults (model null; base URL: the local preset's own, else null) unless the same
 *   change sends them.
 * - No preset: no model or base URL. Cloud: no base URL; the model is the preset's own (sent or not, stored as null).
 *   Local: a loopback base URL. Custom: a base URL.
 * - A loopback destination needs no disclosure, so the ack is cleared (`null`): cloud A → local → A asks again. Any
 *   other destination keeps the ack; main compares it with `===` before each turn (M2-18), so another origin asks.
 */
export function applyAiChange(ai: AiSettings, change: AiSettingsChange): AiSettings | undefined {
  const dailyTokenBudget = change.dailyTokenBudget ?? ai.dailyTokenBudget;
  if (change.preset === undefined && change.model === undefined && change.baseUrl === undefined) {
    return { ...ai, dailyTokenBudget };
  }
  const preset = change.preset ?? ai.preset;
  const fresh = change.preset !== undefined && change.preset !== ai.preset;
  const def = preset === null ? undefined : PROVIDER_PRESETS[preset];
  const model = change.model !== undefined ? change.model : fresh ? null : ai.model;
  const baseUrl =
    change.baseUrl !== undefined
      ? change.baseUrl
      : fresh
        ? def?.kind === 'local'
          ? def.defaultBaseUrl
          : null
        : ai.baseUrl;
  const next = { ...ai, preset, model, baseUrl, dailyTokenBudget };
  if (def === undefined) return model === null && baseUrl === null ? next : undefined;
  switch (def.kind) {
    case 'cloud':
      if (baseUrl !== null || (model !== null && model !== def.modelId)) return undefined;
      return { ...next, model: null };
    case 'local':
      if (baseUrl === null || !isLoopbackDestination(baseUrl)) return undefined;
      return { ...next, disclosureAck: null };
    case 'custom':
      if (baseUrl === null) return undefined;
      return isLoopbackDestination(baseUrl) ? { ...next, disclosureAck: null } : next;
  }
}

const tally = (rows: readonly UsageRow[]): UsageTally => ({
  tokens: rows.reduce((sum, row) => sum + row.input + row.output, 0),
  costMicroUsd: rows.reduce((sum, row) => sum + row.costMicroUsd, 0),
  requests: rows.reduce((sum, row) => sum + row.requests, 0),
});

export function registerAiSettingsIpc(ipc: IpcRouter, deps: AiSettingsDeps): void {
  const { settings, secrets, db } = deps;
  const writes = { rate: rateOf(SETTINGS_WRITE_RATE, deps.clock) };

  const view = (): ResponseOf<'ai:get'> => {
    const { ai } = settings.get();
    return {
      preset: ai.preset,
      model: ai.model,
      baseUrl: ai.baseUrl,
      dailyTokenBudget: ai.dailyTokenBudget,
      secrets: secrets.state(),
      keysLocked: secrets.locked(),
      keyDestination: customDestination(ai) ?? null,
      keySaved: {
        haiku: secrets.hasKey('haiku'),
        opus: secrets.hasKey('opus'),
        'openai-compatible': secrets.hasKey('openai-compatible', customDestination(ai)),
      },
    };
  };

  ipc.handle(CHANNEL.aiGet, view);
  ipc.handle(
    CHANNEL.aiSet,
    (change): ResponseOf<'ai:set'> => {
      const next = applyAiChange(settings.get().ai, change);
      if (next === undefined) return { ok: false, code: 'invalid' };
      settings.set({ ai: next });
      deps.changed();
      return { ok: true, view: view() };
    },
    writes,
  );
  ipc.handle(
    CHANNEL.aiSetKey,
    (request): ResponseOf<'ai:set-key'> => {
      if (request.preset !== 'openai-compatible') return secrets.setKey(request.preset, request.key);
      const stored = customDestination(settings.get().ai);
      if (stored === undefined || request.destination !== stored) return { ok: false, code: 'stale-destination' };
      return secrets.setKey(request.preset, request.key, stored);
    },
    writes,
  );
  ipc.handle(CHANNEL.aiClearKey, ({ preset }) => secrets.clearKey(preset), writes);
  ipc.handle(
    CHANNEL.aiResetKeys,
    (): ResponseOf<'ai:reset-keys'> => {
      const result = secrets.reset();
      // The chat's «cannot chat» state may change (no key any more).
      if (result.ok) deps.changed();
      return result;
    },
    writes,
  );

  ipc.handle(
    CHANNEL.aiTest,
    async (): Promise<ResponseOf<'ai:test'>> => {
      const { ai } = settings.get();
      if (ai.preset === null) return { ok: false, code: 'no-provider' };
      // Cloud presets need their key. Ollama has none, and a custom endpoint may be keyless (a loopback server): the
      // probe goes without one and reports `auth` when the endpoint wants a key.
      if (PROVIDER_PRESETS[ai.preset].kind === 'cloud') {
        if (secrets.state() === 'no-secrets') return { ok: false, code: 'no-secrets' };
        if (!secrets.hasKey(ai.preset)) return { ok: false, code: 'no-key' };
      }
      return deps.probe();
    },
    { rate: rateOf(AI_TEST_RATE, deps.clock) },
  );

  ipc.handle(CHANNEL.aiUsage, (): ResponseOf<'ai:usage'> => {
    const today = localDay(deps.now(), deps.tzOffsetMin());
    const monthStart = localMonthStart(today);
    const rows = db.loadUsage(monthStart, today);
    if (rows === undefined) return { kind: 'unavailable' };
    const month = tally(rows);
    const replies = db.countReplies(Math.max(0, localDayStart(monthStart, deps.tzOffsetMin())));
    return {
      kind: 'ok',
      day: tally(rows.filter((row) => row.day === today)),
      month,
      dailyTokenBudget: settings.get().ai.dailyTokenBudget,
      perMessage:
        replies !== undefined && replies >= MEASURED_HINT_MIN_MESSAGES
          ? { costMicroUsd: Math.round(month.costMicroUsd / replies), messages: replies }
          : null,
    };
  });

  ipc.handle(CHANNEL.memoryList, () => ({
    facts: db.loadMemoryFacts(MEMORY_FACTS.storedMax).map(({ id, text, source, createdAt, updatedAt }) => ({
      id,
      text,
      source,
      createdAt,
      updatedAt,
    })),
  }));
  ipc.handle(
    CHANNEL.memoryUpdate,
    ({ id, text }): ResponseOf<'memory:update'> =>
      looksLikeSecret(text) ? { ok: false, code: 'secret' } : db.updateMemoryFact(id, text, deps.now()),
    writes,
  );
  ipc.handle(CHANNEL.memoryDelete, ({ id }) => ({ deleted: db.deleteMemoryFact(id) }), writes);
  ipc.handle(
    CHANNEL.memoryClear,
    (): ResponseOf<'memory:clear'> => {
      const deleted = db.clearMemoryFacts();
      return deleted === undefined ? { ok: false, code: 'not-stored' } : { ok: true, deleted };
    },
    writes,
  );
}
