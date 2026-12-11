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
// `ai:usage.perMessage` (`measuredPerMessage`) = this month's cost per token × the tokens of this month's model replies
// ÷ their count, once `MEASURED_HINT_MIN_MESSAGES` replies exist. The messages table has no provider column, so the
// figure is shown only while this month's usage rows all belong to one provider and that is the selected preset
// (accepted limitation: switching presets mid-month hides it until the next month). Weighting by the replies' tokens
// keeps the estimated input charged for failed or aborted turns (`chargeUnfinished`; they store no assistant row) out
// of it. `ai:test` probes are free GETs and record no usage.
// Rate gates (one budget each): writes `SETTINGS_WRITE_RATE`, reads (`ai:get`, `ai:usage`, `memory:list`)
// `IPC_READ_RATE` (M2-29 review), `ai:test` `AI_TEST_RATE`.
import {
  AI_TEST_RATE,
  MEASURED_HINT_MIN_MESSAGES,
  IPC_READ_RATE,
  MEMORY_FACTS,
  SETTINGS_WRITE_RATE,
} from '../../content/ai.ts';
import { PROVIDER_PRESETS } from '../../content/providers.ts';
import { localDay, localDayStart, localMonthStart } from '../../core/clock.ts';
import { looksLikeSecret } from './secret-like.ts';
import { destinationOf, isLoopbackDestination } from '../../shared/ai-worker.ts';
import { CHANNEL, type AiSettingsChange, type ResponseOf, type UsageTally } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';
import type { Db, MeasuredReplies, UsageRow } from '../storage/db.ts';
import type { PresetId } from '../../content/providers.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';

/** What settings may do with secrets: never `getKey`. */
export type SettingsSecrets = Pick<SecretsStore, 'state' | 'hasKey' | 'setKey' | 'clearKey' | 'locked' | 'reset'>;

export interface AiSettingsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  readonly secrets: SettingsSecrets;
  readonly db: Pick<
    Db,
    'loadMemoryFacts' | 'updateMemoryFact' | 'deleteMemoryFact' | 'clearMemoryFacts' | 'loadUsage' | 'measuredReplies'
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
type PerMessage = NonNullable<Extract<ResponseOf<'ai:usage'>, { kind: 'ok' }>['perMessage']>;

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

/**
 * The measured cost per reply this month, or null: fewer than `MEASURED_HINT_MIN_MESSAGES` replies, no tokens, or a
 * month whose usage is not all the selected preset's (the replies cannot be told apart by provider). The month cost is
 * scaled by the replies' share of its tokens, so input charged for turns without a reply does not count.
 */
export function measuredPerMessage(
  rows: readonly UsageRow[],
  measured: MeasuredReplies | undefined,
  preset: PresetId | null,
): PerMessage | null {
  if (measured === undefined || measured.replies < MEASURED_HINT_MIN_MESSAGES) return null;
  if (preset === null || rows.length === 0 || rows.some((row) => row.provider !== preset)) return null;
  const month = tally(rows);
  if (month.tokens <= 0) return null;
  const share = Math.min(1, measured.tokens / month.tokens);
  return { costMicroUsd: Math.round((month.costMicroUsd * share) / measured.replies), messages: measured.replies };
}

export function registerAiSettingsIpc(ipc: IpcRouter, deps: AiSettingsDeps): void {
  const { settings, secrets, db } = deps;
  const writes = { rate: rateOf(SETTINGS_WRITE_RATE, deps.clock) };
  const reads = { rate: rateOf(IPC_READ_RATE, deps.clock) };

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

  ipc.handle(CHANNEL.aiGet, view, reads);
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
    async (request): Promise<ResponseOf<'ai:set-key'>> => {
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
    async (): Promise<ResponseOf<'ai:reset-keys'>> => {
      const result = await secrets.reset();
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

  ipc.handle(
    CHANNEL.aiUsage,
    (): ResponseOf<'ai:usage'> => {
      const today = localDay(deps.now(), deps.tzOffsetMin());
      const monthStart = localMonthStart(today);
      const rows = db.loadUsage(monthStart, today);
      if (rows === undefined) return { kind: 'unavailable' };
      const month = tally(rows);
      const measured = db.measuredReplies(Math.max(0, localDayStart(monthStart, deps.tzOffsetMin())));
      return {
        kind: 'ok',
        day: tally(rows.filter((row) => row.day === today)),
        month,
        dailyTokenBudget: settings.get().ai.dailyTokenBudget,
        perMessage: measuredPerMessage(rows, measured, settings.get().ai.preset),
      };
    },
    reads,
  );

  ipc.handle(
    CHANNEL.memoryList,
    () => ({
      facts: db.loadMemoryFacts(MEMORY_FACTS.storedMax).map(({ id, text, source, createdAt, updatedAt }) => ({
        id,
        text,
        source,
        createdAt,
        updatedAt,
      })),
    }),
    reads,
  );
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
