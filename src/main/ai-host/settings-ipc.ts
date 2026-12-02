// The settings window's AI channels in main (plan M2-17; the UI is M2-23). The router has already checked that the
// sender is the settings window's page and parsed the payload against `shared/ipc.ts`; these handlers only act.
// Keys (M2-10/11 review): the renderer learns `state()` and `hasKey(preset)` for the current destination, nothing
// more. The secrets slice given here has no `getKey` (by type), so no channel can read a key; `ai:set-key` receives
// the pasted key already trimmed and checked with `apiKeySchema` and answers a `SetKeyResult` only.
// Stubs until their step (stated, never silent in the UI because no UI calls them before then):
//   - `ai:test` checks main's own preconditions (preset, key, `safeStorage`), then the injected `probe`; without one
//     (until M2-18 connects the worker's `probeProvider`) it answers `provider`;
//   - `memory:update` answers `not-stored` (the DB has no edit yet; M2-23 adds it with the editor);
//   - `ai:usage` `perMessage` is null (the measured cost per message needs the reply count, M2-23);
//   - `settings:open-link` opens nothing (the https allow-list `app/external.ts` comes with M2-18).
import { AI_TEST_RATE, CHAT_ACTION_RATE, MEMORY_FACTS, SETTINGS_WRITE_RATE } from '../../content/ai.ts';
import { localDay } from '../../core/clock.ts';
import { destinationOf } from '../../shared/ai-worker.ts';
import { CHANNEL, type ResponseOf, type UsageTally } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';
import type { Db, UsageRow } from '../storage/db.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** What settings may do with secrets: never `getKey`. */
export type SettingsSecrets = Pick<SecretsStore, 'state' | 'hasKey' | 'setKey' | 'clearKey'>;

export interface AiSettingsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  readonly secrets: SettingsSecrets;
  readonly db: Pick<Db, 'loadMemoryFacts' | 'deleteMemoryFact' | 'loadUsage'>;
  /** Wall clock (ms) and the local time zone, for the usage days. */
  readonly now: () => number;
  readonly tzOffsetMin: () => number;
  /** Monotonic clock for the rate gates. */
  readonly clock: () => number;
  /** The provider check with a free request (M2-18: the worker's `probeProvider`); absent → `provider`. */
  readonly probe?: () => Promise<ResponseOf<'ai:test'>>;
}

/** The destination the stored endpoint sends to (the custom endpoint's key is bound to it). */
const storedDestination = (ai: Settings['ai']): string | undefined =>
  ai.baseUrl === null ? undefined : destinationOf(ai.baseUrl);

/** The local day `day` falls in, back to the first of its calendar month. */
const monthStartOf = (day: number): number => day - (new Date(day * MS_PER_DAY).getUTCDate() - 1);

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
      keySaved: {
        haiku: secrets.hasKey('haiku'),
        opus: secrets.hasKey('opus'),
        'openai-compatible': secrets.hasKey('openai-compatible', storedDestination(ai)),
      },
    };
  };

  ipc.handle(CHANNEL.aiGet, view);
  ipc.handle(
    CHANNEL.aiSet,
    (change) => {
      const { ai } = settings.get();
      // Only the fields sent; `settings.set` refuses a key holding `undefined`.
      const next: Settings['ai'] = {
        ...ai,
        ...(change.preset === undefined ? {} : { preset: change.preset }),
        ...(change.model === undefined ? {} : { model: change.model }),
        ...(change.baseUrl === undefined ? {} : { baseUrl: change.baseUrl }),
        ...(change.dailyTokenBudget === undefined ? {} : { dailyTokenBudget: change.dailyTokenBudget }),
      };
      settings.set({ ai: next });
      return view();
    },
    writes,
  );
  ipc.handle(
    CHANNEL.aiSetKey,
    ({ preset, key }) => secrets.setKey(preset, key, storedDestination(settings.get().ai)),
    writes,
  );
  ipc.handle(CHANNEL.aiClearKey, ({ preset }) => secrets.clearKey(preset), writes);

  ipc.handle(
    CHANNEL.aiTest,
    async (): Promise<ResponseOf<'ai:test'>> => {
      const { ai } = settings.get();
      if (ai.preset === null) return { ok: false, code: 'no-provider' };
      if (ai.preset !== 'ollama') {
        if (secrets.state() === 'no-secrets') return { ok: false, code: 'no-secrets' };
        if (!secrets.hasKey(ai.preset, storedDestination(ai))) return { ok: false, code: 'no-key' };
      }
      // Stub until M2-18 hands in the worker's probe.
      return deps.probe ? deps.probe() : { ok: false, code: 'provider' };
    },
    { rate: rateOf(AI_TEST_RATE, deps.clock) },
  );

  ipc.handle(CHANNEL.aiUsage, (): ResponseOf<'ai:usage'> => {
    const today = localDay(deps.now(), deps.tzOffsetMin());
    const rows = db.loadUsage(monthStartOf(today), today);
    if (rows === undefined) return { kind: 'unavailable' };
    return {
      kind: 'ok',
      day: tally(rows.filter((row) => row.day === today)),
      month: tally(rows),
      dailyTokenBudget: settings.get().ai.dailyTokenBudget,
      perMessage: null,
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
  // Stub until M2-23 (the DB has no edit yet).
  ipc.handle(CHANNEL.memoryUpdate, () => ({ ok: false, code: 'not-stored' }), writes);
  ipc.handle(CHANNEL.memoryDelete, ({ id }) => ({ deleted: db.deleteMemoryFact(id) }), writes);
  ipc.handle(
    CHANNEL.memoryClear,
    () => ({
      deleted: db.loadMemoryFacts(MEMORY_FACTS.storedMax).filter((fact) => db.deleteMemoryFact(fact.id)).length,
    }),
    writes,
  );
  // Stub until M2-18's `app/external.ts` allow-list: nothing is opened.
  ipc.on(CHANNEL.settingsOpenLink, () => undefined, { rate: rateOf(CHAT_ACTION_RATE, deps.clock) });
}
