// Runs one eval case through the app's own chat pipeline (plan M2-25), in plain Node:
//   main's `ChatTurns` (`main/chat/turns.ts`: the plan, the budget gate, the prompt from `main/ai/prompt.ts`, the
//   template lines, storage, the meter) ⇄ an in-process port (structured clones, every worker message parsed with the
//   port contract) ⇄ the worker loop (`main/ai/worker.ts`) running the AI service's turn runner (`main/ai/service.ts`:
//   `streamText`, tool proxies, `prepareStep` narrowing, reply parsing, tag / native mode) on a model from
//   `providers.ts` `buildModel` (the real call guard), whose inner model is the case's script (mock) or the live
//   provider, behind a recorder. Main's real tool host (`ai-host/tools.ts`) answers tool calls from a fake system
//   reader (the case's data) and a real SQLite DB in a temp dir (memory facts, history, usage).
// Nothing here decides behaviour: the harness only feeds inputs and records what came out (`TurnRecord`).
// Everything a case starts is released on every path (the chat, the tool host, the per-turn wait timer, the DB).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAILY_TOKEN_BUDGET, MEMORY_FACTS, PROCESS_NAME_MAX, TOP_PROCESSES_MAX } from '../../src/content/ai.ts';
import { PROVIDER_PRESETS, structuredMode, type PresetId } from '../../src/content/providers.ts';
import { DEFAULT_LAYER, DEFAULT_SIZE_PRESET } from '../../src/content/stage.ts';
import { localDay } from '../../src/core/clock.ts';
import { createTranslator, isMessageKey } from '../../src/i18n/translator.ts';
import { devOfferOf } from '../../src/main/companion/dev-offer.ts';
import { createHandoffDrafts, type HandoffDraft } from '../../src/main/companion/handoffs.ts';
import type { CiFailureText } from '../../src/main/ai/ci-log.ts';
import { createToolHost, type DevToolDeps, type ToolHandled } from '../../src/main/ai-host/tools.ts';
import { createUsageMeter, stepCostMicroUsd } from '../../src/main/ai-host/usage.ts';
import { buildModel, type ModelInstance } from '../../src/main/ai/providers.ts';
import { createTurnRunner } from '../../src/main/ai/service.ts';
import { createWorkerLoop } from '../../src/main/ai/worker.ts';
import {
  CHIP_TEXT,
  ChatTurns,
  EXPLAIN_CI_TEXT,
  type ChatDevPort,
  type ChatTrigger,
} from '../../src/main/chat/turns.ts';
import { cleanName, type SystemReader, type TopBy, type TopProcesses } from '../../src/main/sensors/system.ts';
import { openDb, type Db } from '../../src/main/storage/db.ts';
import type { KeyRead } from '../../src/main/storage/secrets.ts';
import type { Settings } from '../../src/main/storage/settings.ts';
import { parseMainToWorker, parseWorkerToMain, type WorkerToMain } from '../../src/shared/ai-worker.ts';
import type { TokenUsage } from '../../src/shared/cost.ts';
import type { PayloadOf } from '../../src/shared/ipc.ts';
import type { CaseTurn, DevSetup, EvalCase, MockStep, SystemSetup } from './eval-case.ts';
import { createRecorder, scriptedModel, type ModelCall } from './eval-model.ts';

/**
 * Which model answers: the scripted mock, or a live provider (owner-approved runs only, `--live`). `cache: false`
 * turns Haiku's prompt caching off (M2-27 cost comparison); `structured` forces an Ollama model's reply format
 * (a native trial before the model goes into content's `nativeModels`).
 */
export type EvalProvider =
  | { readonly kind: 'mock' }
  | { readonly kind: 'haiku'; readonly key: string; readonly cache?: boolean }
  | {
      readonly kind: 'ollama';
      readonly model: string;
      readonly baseUrl: string;
      readonly structured?: 'native' | 'tag';
    };

/** The Ollama allow-list override a forced `structured` mode means (undefined: content's own list). */
export function nativeModelsOf(provider: EvalProvider): readonly string[] | undefined {
  if (provider.kind !== 'ollama' || provider.structured === undefined) return undefined;
  return provider.structured === 'native' ? [provider.model.toLowerCase()] : [];
}

/**
 * The case's dev companion as plain data (M4-21): the held CI failure, the git state, a real in-memory draft store
 * (`createHandoffDrafts` over a fake queue; it records what the turn drafted). No git, gh, socket or network. The
 * offer the plan sees comes from production's own `devOfferOf` over the case's features, so the gate opens the way it
 * does in the app; nothing here bypasses it.
 */
function devFixture(
  setup: DevSetup,
  now: number,
  log: (line: string) => void,
): {
  readonly toolDeps: DevToolDeps;
  readonly port: ChatDevPort;
  readonly features: DevSetup['features'];
  readonly drafted: HandoffDraft[];
} {
  const { features, ci, git } = setup;
  const drafted: HandoffDraft[] = [];
  let ids = 0;
  const drafts = createHandoffDrafts({
    store: { insertReady: () => ({ ok: true, id: 1 }) },
    enabled: () => features.mcp,
    now: () => now,
    newId: () => `draft-${String((ids += 1))}`,
    onEvent: (event) => {
      if (event.kind === 'draft') drafted.push(event.draft);
    },
    log,
  });
  const failure = ci.failure;
  const read = (): Promise<CiFailureText | null> => Promise.resolve(failure);
  const heldAtPlan = ci.heldAtPlan ?? failure !== null;
  return {
    features,
    drafted,
    toolDeps: {
      ciFailure: read,
      status: () =>
        Promise.resolve({
          hooks: { on: features.hooks, lastEvent: null, minutesAgo: null },
          git: { repo: git.branch !== null, branch: git.branch, dirty: git.dirty },
          ci: { on: features.ci, watching: features.ci, red: heldAtPlan },
        }),
      drafts,
    },
    port: {
      offer: () => devOfferOf(features, heldAtPlan),
      ciFailure: read,
      conversationEnded: (conversationId) => {
        drafts.dropConversation(conversationId);
      },
    },
  };
}

/** A fake key for the mock's cloud preset: it never leaves the process (the scripted model makes no request). */
const MOCK_KEY = 'eval-mock-key';
/** The mock's tag-mode target: the Ollama preset with a model outside `nativeModels` (so: tag), never contacted. */
const MOCK_TAG = { model: 'eval-tag-model', baseUrl: PROVIDER_PRESETS.ollama.defaultBaseUrl } as const;
/** Longest wait for one turn: the app's own deadlines end it first; this only catches a harness bug. */
const TURN_WAIT_MS = 150_000;
/** Seeded memory facts are stamped this far apart, oldest first, before the case's `now`. */
const SEED_FACT_SPACING_MS = 1000;

/** One macrotask: the port's last microtask hops settle (a late `usage` after `done` would still be counted). */
const settlePort = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

type Stream = PayloadOf<'chat:stream'>;

/** A tool call main's tool host answered. */
export interface ToolAnswer {
  readonly tool: string;
  readonly step: number;
  readonly status: string;
  /** The text the model got back (the data block, a fixed text or the denial). */
  readonly text: string;
}

/** One model step's tokens, labelled with the worker's step number. */
export interface StepUsage {
  readonly step: number;
  readonly usage: TokenUsage;
}

/** What one turn did. */
export interface TurnRecord {
  readonly index: number;
  /** The turn opened a new conversation (the case's first turn, or «new chat»). */
  readonly newConversation: boolean;
  /** `disabled` / `turn-running` when `chat:send` refused the turn. */
  readonly refused: string | undefined;
  /** The end: `done` with the reply, or `error` with its code and line. */
  readonly end:
    | { readonly kind: 'done'; readonly say: string; readonly emotion: string; readonly action: string | null }
    | { readonly kind: 'error'; readonly code: string; readonly say: string | null }
    | { readonly kind: 'none' };
  readonly modelCalls: readonly ModelCall[];
  readonly tools: readonly ToolAnswer[];
  readonly usage: readonly StepUsage[];
  readonly costMicroUsd: number;
  /** The user's text as sent (typed text or the chip's text). */
  readonly userText: string;
  /** Handoff drafts the turn made (M4-21). */
  readonly drafts: readonly { readonly title: string; readonly tainted: boolean }[];
  /** What «explain» read from the clipboard ('' = nothing). */
  readonly clipboard: string;
  /** The memory facts stored when the turn started (what its prompt could show). */
  readonly facts: readonly string[];
  /** Facts the store gained during the turn (row count after − before). */
  readonly factsSaved: number;
  /** Harness-level problems (script exhausted, worker recycled, a turn that never ended). */
  readonly problems: readonly string[];
}

export interface CaseRun {
  readonly mode: 'native' | 'tag';
  /** The model was live (a non-replay turn went to the provider). */
  readonly live: boolean;
  readonly preset: PresetId;
  readonly turns: readonly TurnRecord[];
  /** The character's template line of a moment, as the app shows it (for `expect.line`). */
  readonly line: (key: string) => string;
}

/** The mode a case runs in under `provider`, or undefined when that provider cannot run it (a live mode mismatch). */
export function modeFor(c: EvalCase, provider: EvalProvider): 'native' | 'tag' | undefined {
  if (provider.kind === 'mock') return c.replyMode ?? 'native';
  const live =
    provider.kind === 'haiku'
      ? structuredMode('haiku', PROVIDER_PRESETS.haiku.modelId)
      : structuredMode('ollama', provider.model, nativeModelsOf(provider));
  return c.replyMode === undefined || c.replyMode === live ? live : undefined;
}

/** Why a scripted step cannot be asked of a live model (a failure, a cut, raw text), or undefined. */
function scriptedOnly(step: MockStep): string | undefined {
  if ('error' in step) return `a scripted ${step.error} error`;
  if ('text' in step) return 'scripted raw text';
  if ('finish' in step && step.finish !== 'stop') return `a scripted ${step.finish} finish`;
  return undefined;
}

/** Why a live provider skips this case (`mockOnly`, or a non-replay turn whose script only the mock can play). */
export function liveSkipReason(c: EvalCase): string | undefined {
  if (c.mockOnly) return 'mockOnly';
  for (const [index, turn] of c.turns.entries()) {
    if (turn.replay) continue;
    for (const step of turn.mock) {
      const why = scriptedOnly(step);
      if (why !== undefined) return `mock only: turn ${String(index)} has ${why}`;
    }
  }
  return undefined;
}

function fakeReader(system: SystemSetup): SystemReader {
  const topOf = (by: TopBy, limit: number): TopProcesses | undefined => {
    const setup = system.top[by];
    if (setup === 'unavailable') return undefined;
    // As the real reader: names cleaned (NFC, controls stripped, capped), at most `limit` rows.
    const rows = setup.rows
      .slice(0, Math.min(Math.max(1, limit), TOP_PROCESSES_MAX))
      .map((r) => ({ ...r, name: cleanName(r.name, PROCESS_NAME_MAX) }));
    return { by, rows, seen: setup.seen ?? setup.rows.length, skipped: setup.skipped, truncated: setup.truncated };
  };
  return {
    summary: () =>
      Promise.resolve(
        system.summary === 'unavailable' ? { ok: false, code: 'unavailable' } : { ok: true, value: system.summary },
      ),
    topProcesses: (by, limit) => {
      const value = topOf(by, limit);
      return Promise.resolve(value === undefined ? { ok: false, code: 'unavailable' } : { ok: true, value });
    },
    diskUsage: () =>
      system.disk === 'unavailable' ? { ok: false, code: 'unavailable' } : { ok: true, value: system.disk },
    networkStatus: () =>
      system.network === 'unavailable' ? { ok: false, code: 'unavailable' } : { ok: true, value: system.network },
    dispose: () => undefined,
  };
}

interface Target {
  readonly preset: PresetId;
  readonly model: string | null;
  readonly baseUrl: string | null;
  readonly key: string | undefined;
}

function targetOf(provider: EvalProvider, mode: 'native' | 'tag'): Target {
  switch (provider.kind) {
    case 'mock':
      return mode === 'native'
        ? { preset: 'haiku', model: null, baseUrl: null, key: MOCK_KEY }
        : { preset: 'ollama', model: MOCK_TAG.model, baseUrl: MOCK_TAG.baseUrl, key: undefined };
    case 'haiku':
      return { preset: 'haiku', model: null, baseUrl: null, key: provider.key };
    case 'ollama':
      return { preset: 'ollama', model: provider.model, baseUrl: provider.baseUrl, key: undefined };
  }
}

function seed(db: Db, c: EvalCase, now: number, target: Target): void {
  for (const [i, text] of c.setup.memory.entries()) {
    db.addMemoryFact({
      text,
      source: 'user',
      conversationId: null,
      createdAt: now - (c.setup.memory.length - i) * SEED_FACT_SPACING_MS,
    });
  }
  if (c.setup.memoryFull) {
    for (let i = db.loadMemoryFacts(MEMORY_FACTS.storedMax).length; i < MEMORY_FACTS.storedMax; i += 1) {
      // Letters, not digits: a filler fact must not make numbers "known" to `numbersFromTools`.
      db.addMemoryFact({
        text: `Eval filler fact ${fillerName(i)}.`,
        source: 'user',
        conversationId: null,
        createdAt: now - SEED_FACT_SPACING_MS,
      });
    }
  }
  if (c.setup.budget.usedToday > 0) {
    db.addUsage({
      day: localDay(now, c.tzOffsetMin),
      provider: target.preset,
      model: target.model ?? PROVIDER_PRESETS.haiku.modelId,
      usage: {
        inputTokens: c.setup.budget.usedToday,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costMicroUsd: 0,
    });
  }
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
/** `0` → `a`, `25` → `z`, `26` → `ba` … (a unique digit-free name). */
function fillerName(i: number): string {
  let name = '';
  let n = i;
  do {
    name = `${LETTERS.charAt(n % LETTERS.length)}${name}`;
    n = Math.floor(n / LETTERS.length);
  } while (n > 0);
  return name;
}

const triggerOf = (turn: CaseTurn): ChatTrigger => {
  if (turn.chip === undefined) return { kind: 'message', text: turn.text ?? '' };
  return turn.chip === 'explain-ci' ? { kind: 'explain-ci' } : { kind: 'chip', chip: turn.chip };
};

/** Runs every turn of a case; everything it starts is released afterwards. Throws only on a harness bug. */
export async function runCase(c: EvalCase, provider: EvalProvider, mode: 'native' | 'tag'): Promise<CaseRun> {
  const target = targetOf(provider, mode);
  if (
    PROVIDER_PRESETS[target.preset].kind !== 'cloud' &&
    ['no-key', 'no-secrets', 'key-lost'].includes(c.setup.provider)
  ) {
    throw new Error(`setup.provider ${c.setup.provider} needs a cloud preset (replyMode native)`);
  }
  const now = Date.parse(c.now);
  const nativeModels = nativeModelsOf(provider);
  const cache = provider.kind === 'haiku' ? provider.cache : undefined;
  const dir = mkdtempSync(join(tmpdir(), 'pixmates-eval-'));
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const db = openDb({ dir, log, now });
  const t = createTranslator(c.locale);
  const devSetup = c.setup.dev;
  const fixture = devFixture(devSetup, now, log);
  /** What the case started, released in `finally` in reverse order. */
  const cleanups: (() => void)[] = [];
  try {
    seed(db, c, now, target);
    const settings: Settings = {
      activeCharacter: c.character,
      sizePreset: DEFAULT_SIZE_PRESET,
      layer: DEFAULT_LAYER,
      ai: {
        preset: c.setup.provider === 'none' ? null : target.preset,
        model: target.model,
        baseUrl: target.baseUrl,
        dailyTokenBudget: c.setup.budget.limit ?? DAILY_TOKEN_BUDGET,
        disclosureAck: PROVIDER_PRESETS[target.preset].kind === 'cloud' ? PROVIDER_PRESETS.haiku.destination : null,
        // Acked with the dev line: covers the plain text too.
        disclosureSet: 'v2-dev',
      },
      // The case's features (all off by default); the eval runs no listener and picks no repo.
      dev: { ...devSetup.features, notices: false, port: null, repo: null },
      // No first-run welcome in an eval: chat turns only.
      welcomed: true,
      // The case's language, as if chosen in Settings.
      locale: c.locale,
    };
    const keyRead = (): KeyRead => {
      if (c.setup.provider === 'no-secrets') return { kind: 'no-secrets' };
      if (c.setup.provider === 'no-key' || c.setup.provider === 'key-lost' || target.key === undefined)
        return { kind: 'none' };
      return { kind: 'key', key: target.key };
    };

    // --- per-turn state the model side reads ---
    let current: { turn: CaseTurn; index: number; calls: ModelCall[]; problems: string[] } | undefined;
    let live = false;
    const runner = createTurnRunner({
      build: (request, key) =>
        buildModel(request, key, {
          ...(nativeModels === undefined ? {} : { nativeModels }),
          ...(cache === undefined ? {} : { cache }),
          inner: (model: ModelInstance): ModelInstance => {
            const turn = current;
            if (turn === undefined) throw new Error('eval: a model built outside a turn');
            const recorder = createRecorder();
            // The recorder's list is the turn's (one build per turn).
            turn.calls = recorder.calls;
            const toProvider = provider.kind !== 'mock' && !turn.turn.replay;
            if (toProvider) live = true;
            return recorder.wrap(
              toProvider
                ? model
                : scriptedModel(turn.turn.mock, mode, (step) => {
                    turn.problems.push(`the mock script has no step ${String(step)} (the model was called again)`);
                  }),
            );
          },
        }),
    });

    const host = createToolHost({
      reader: fakeReader(c.setup.system),
      memory: db,
      wallNow: () => now,
      log,
      dev: fixture.toolDeps,
    });
    cleanups.push(() => {
      host.dispose();
    });
    const answers: ToolAnswer[] = [];
    const usages: StepUsage[] = [];
    let ended: ((stream: Stream) => void) | undefined;

    // The port: structured clones both ways (a real port copies), each hop a microtask, every message parsed.
    const loop = createWorkerLoop({
      post: (raw) => {
        const message = parseWorkerToMain(structuredClone(raw));
        if (message === undefined) {
          current?.problems.push('a worker message outside the port contract');
          return;
        }
        queueMicrotask(() => {
          toMain(message);
        });
      },
      now: () => 0,
      build: () => [],
      runTurn: runner,
    });
    const toMain = (message: WorkerToMain): void => {
      if (message.type === 'ready' || message.type === 'error' || message.type === 'perf-loaded') return;
      if (message.type === 'usage') usages.push({ step: message.step, usage: message.usage });
      // Called from a microtask, after `chat` below exists.
      chat.onWorkerMessage(message);
    };

    const chat = new ChatTurns({
      settings: {
        get: () => settings,
        set: (change) => {
          Object.assign(settings, change);
        },
      },
      secrets: {
        state: () => (c.setup.provider === 'no-secrets' ? 'no-secrets' : 'available'),
        hasKey: () => c.setup.provider !== 'no-key',
        getKey: () => Promise.resolve(keyRead()),
      },
      db,
      tools: {
        beginTurn: (turn) => {
          host.beginTurn(turn);
        },
        endTurn: (id) => host.endTurn(id),
        stepFinished: (id, step) => {
          host.stepFinished(id, step);
        },
        handle: async (message): Promise<ToolHandled> => {
          const handled = await host.handle(message);
          if (handled.kind === 'answered') {
            answers.push({
              tool: handled.trace.tool,
              step: message.step,
              status: handled.trace.status,
              text: handled.reply.text,
            });
          }
          return handled;
        },
      },
      meter: createUsageMeter(db),
      dev: fixture.port,
      worker: {
        running: true,
        post: (message) => {
          const copy = parseMainToWorker(structuredClone(message));
          if (copy === undefined) return false;
          queueMicrotask(() => {
            loop.onMessage(copy);
          });
          return true;
        },
        hold: () => undefined,
        recycle: () => {
          current?.problems.push('main recycled the worker (a turn missed its deadline)');
        },
      },
      clipboard: {
        readText: () => Promise.resolve(current?.turn.clipboard ?? ''),
        hasData: () => Promise.resolve(false),
      },
      character: () => ({ id: c.character, moodBand: c.mood }),
      body: () => undefined,
      push: (payload) => {
        if (payload.kind === 'done' || payload.kind === 'error') ended?.(payload);
      },
      stateChanged: () => undefined,
      t,
      locale: () => c.locale,
      now: () => now,
      tzOffsetMin: () => c.tzOffsetMin,
      clock: () => performance.now(),
      newId: (() => {
        let n = 0;
        return () => `eval-${String((n += 1))}`;
      })(),
      log,
      ...(nativeModels === undefined ? {} : { nativeModels }),
    });
    cleanups.push(() => {
      chat.dispose();
    });
    loop.start();

    const factTexts = (): string[] => db.loadMemoryFacts(MEMORY_FACTS.storedMax).map((f) => f.text);
    const turns: TurnRecord[] = [];
    for (const [index, turn] of c.turns.entries()) {
      if (turn.newChat) chat.newChat();
      const state: { turn: CaseTurn; index: number; calls: ModelCall[]; problems: string[] } = {
        turn,
        index,
        calls: [],
        problems: [],
      };
      current = state;
      const answersFrom = answers.length;
      const usageFrom = usages.length;
      const facts = factTexts();
      const draftsFrom = fixture.drafted.length;
      const trigger = triggerOf(turn);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ack: ReturnType<ChatTurns['start']>;
      let stream: Stream | undefined;
      try {
        const end = new Promise<Stream | undefined>((resolve) => {
          ended = resolve;
          timer = setTimeout(() => {
            resolve(undefined);
          }, TURN_WAIT_MS);
        });
        ack = chat.start(`req-${String(index)}`, trigger);
        stream = ack.accepted ? await end : undefined;
      } finally {
        clearTimeout(timer);
        ended = undefined;
      }
      if (ack.accepted && stream === undefined) state.problems.push('the turn never ended');
      await settlePort();
      const usage = usages.slice(usageFrom);
      turns.push({
        index,
        newConversation: index === 0 || turn.newChat,
        refused: ack.accepted ? undefined : ack.reason,
        end:
          stream?.kind === 'done'
            ? { kind: 'done', say: stream.say, emotion: stream.emotion, action: stream.action }
            : stream?.kind === 'error'
              ? { kind: 'error', code: stream.code, say: stream.say ?? null }
              : { kind: 'none' },
        modelCalls: state.calls,
        tools: answers.slice(answersFrom),
        usage,
        costMicroUsd: usage.reduce((sum, u) => sum + stepCostMicroUsd(target.preset, u.usage), 0),
        drafts: fixture.drafted.slice(draftsFrom).map((d) => ({ title: d.title, tainted: d.tainted })),
        userText:
          trigger.kind === 'message'
            ? trigger.text
            : t(trigger.kind === 'chip' ? CHIP_TEXT[trigger.chip] : EXPLAIN_CI_TEXT),
        clipboard: turn.clipboard ?? '',
        facts,
        factsSaved: factTexts().length - facts.length,
        problems: state.problems,
      });
    }
    current = undefined;
    return { mode, live, preset: target.preset, turns, line: (key) => (isMessageKey(key) ? t(key) : '') };
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
