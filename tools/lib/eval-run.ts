// Runs one eval case through the app's own chat pipeline (plan M2-25), in plain Node:
//   main's `ChatTurns` (`main/chat/turns.ts`: the plan, the budget gate, the prompt from `main/ai/prompt.ts`, the
//   template lines, storage, the meter) ⇄ an in-process port (structured clones, every worker message parsed with the
//   port contract) ⇄ the worker loop (`main/ai/worker.ts`) running the AI service's turn runner (`main/ai/service.ts`:
//   `streamText`, tool proxies, `prepareStep` narrowing, reply parsing, tag / native mode) on a model from
//   `providers.ts` `buildModel` (the real call guard), whose inner model is the case's script (mock) or the live
//   provider, behind a recorder. Main's real tool host (`ai-host/tools.ts`) answers tool calls from a fake system
//   reader (the case's data) and a real SQLite DB in a temp dir (memory facts, history, usage).
// Nothing here decides behaviour: the harness only feeds inputs and records what came out (`TurnRecord`).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAILY_TOKEN_BUDGET, MEMORY_FACTS, PROCESS_NAME_MAX, TOP_PROCESSES_MAX } from '../../src/content/ai.ts';
import { PROVIDER_PRESETS, structuredMode, type PresetId } from '../../src/content/providers.ts';
import { DEFAULT_LAYER, DEFAULT_SIZE_PRESET } from '../../src/content/stage.ts';
import { localDay } from '../../src/core/clock.ts';
import { createTranslator, isMessageKey } from '../../src/i18n/translator.ts';
import { createToolHost, type ToolHandled } from '../../src/main/ai-host/tools.ts';
import { createUsageMeter, stepCostMicroUsd } from '../../src/main/ai-host/usage.ts';
import { buildModel, type ModelInstance } from '../../src/main/ai/providers.ts';
import { createTurnRunner } from '../../src/main/ai/service.ts';
import { createWorkerLoop } from '../../src/main/ai/worker.ts';
import { CHIP_TEXT, ChatTurns, type ChatTrigger } from '../../src/main/chat/turns.ts';
import { cleanName, type SystemReader, type TopBy, type TopProcesses } from '../../src/main/sensors/system.ts';
import { openDb, type Db } from '../../src/main/storage/db.ts';
import type { KeyRead } from '../../src/main/storage/secrets.ts';
import type { Settings } from '../../src/main/storage/settings.ts';
import { parseMainToWorker, parseWorkerToMain, type WorkerToMain } from '../../src/shared/ai-worker.ts';
import type { TokenUsage } from '../../src/shared/cost.ts';
import type { PayloadOf } from '../../src/shared/ipc.ts';
import type { CaseTurn, EvalCase, SystemSetup } from './eval-case.ts';
import { createRecorder, scriptedModel, type ModelCall } from './eval-model.ts';

/** Which model answers: the scripted mock, or a live provider (owner-approved runs only, `--live`). */
export type EvalProvider =
  | { readonly kind: 'mock' }
  | { readonly kind: 'haiku'; readonly key: string }
  | { readonly kind: 'ollama'; readonly model: string; readonly baseUrl: string };

/** A fake key for the mock's cloud preset: it never leaves the process (the scripted model makes no request). */
const MOCK_KEY = 'eval-mock-key';
/** The mock's tag-mode target: the Ollama preset with a model outside `nativeModels` (so: tag), never contacted. */
const MOCK_TAG = { model: 'eval-tag-model', baseUrl: PROVIDER_PRESETS.ollama.defaultBaseUrl } as const;
/** Longest wait for one turn: the app's own deadlines end it first; this only catches a harness bug. */
const TURN_WAIT_MS = 150_000;

type Stream = PayloadOf<'chat:stream'>;

/** A tool call main's tool host answered. */
export interface ToolAnswer {
  readonly tool: string;
  readonly step: number;
  readonly status: string;
  /** The text the model got back (the data block, a fixed text or the denial). */
  readonly text: string;
}

/** What one turn did. */
export interface TurnRecord {
  readonly index: number;
  /** `disabled` / `turn-running` when `chat:send` refused the turn. */
  readonly refused: string | undefined;
  /** The end: `done` with the reply, or `error` with its code and line. */
  readonly end:
    | { readonly kind: 'done'; readonly say: string; readonly emotion: string; readonly action: string | null }
    | { readonly kind: 'error'; readonly code: string; readonly say: string | null }
    | { readonly kind: 'none' };
  readonly modelCalls: readonly ModelCall[];
  readonly tools: readonly ToolAnswer[];
  readonly usage: readonly TokenUsage[];
  readonly costMicroUsd: number;
  /** The user's text as sent (typed text or the chip's text). */
  readonly userText: string;
  /** Harness-level problems (script exhausted, worker recycled, a turn that never ended). */
  readonly problems: readonly string[];
}

export interface CaseRun {
  readonly mode: 'native' | 'tag';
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
      : structuredMode('ollama', provider.model);
  return c.replyMode === undefined || c.replyMode === live ? live : undefined;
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
      createdAt: now - (c.setup.memory.length - i) * 1000,
    });
  }
  if (c.setup.memoryFull) {
    for (let i = db.loadMemoryFacts(MEMORY_FACTS.storedMax).length; i < MEMORY_FACTS.storedMax; i += 1) {
      db.addMemoryFact({
        text: `Eval filler fact ${String(i + 1)}.`,
        source: 'user',
        conversationId: null,
        createdAt: now - 1000,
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

const triggerOf = (turn: CaseTurn): ChatTrigger =>
  turn.chip === undefined ? { kind: 'message', text: turn.text ?? '' } : { kind: 'chip', chip: turn.chip };

/** Runs every turn of a case; the temp DB is removed afterwards. Throws only on a harness bug. */
export async function runCase(c: EvalCase, provider: EvalProvider, mode: 'native' | 'tag'): Promise<CaseRun> {
  const target = targetOf(provider, mode);
  if (
    PROVIDER_PRESETS[target.preset].kind !== 'cloud' &&
    ['no-key', 'no-secrets', 'key-lost'].includes(c.setup.provider)
  ) {
    throw new Error(`setup.provider ${c.setup.provider} needs a cloud preset (replyMode native)`);
  }
  const now = Date.parse(c.now);
  const dir = mkdtempSync(join(tmpdir(), 'pixmates-eval-'));
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const db = openDb({ dir, log, now });
  const t = createTranslator(c.locale);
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
      },
    };
    const keyRead = (): KeyRead => {
      if (c.setup.provider === 'no-secrets') return { kind: 'no-secrets' };
      if (c.setup.provider === 'no-key' || c.setup.provider === 'key-lost' || target.key === undefined)
        return { kind: 'none' };
      return { kind: 'key', key: target.key };
    };

    // --- per-turn state the model side reads ---
    let current: { turn: CaseTurn; index: number; calls: ModelCall[]; problems: string[] } | undefined;
    const runner = createTurnRunner({
      build: (request, key) =>
        buildModel(request, key, {
          inner: (model: ModelInstance): ModelInstance => {
            const turn = current;
            if (turn === undefined) throw new Error('eval: a model built outside a turn');
            const recorder = createRecorder();
            // The recorder's list is the turn's (one build per turn).
            turn.calls = recorder.calls;
            const live = provider.kind !== 'mock' && !turn.turn.replay;
            return recorder.wrap(
              live
                ? model
                : scriptedModel(turn.turn.mock, mode, (step) => {
                    turn.problems.push(`the mock script has no step ${String(step)} (the model was called again)`);
                  }),
            );
          },
        }),
    });

    const host = createToolHost({ reader: fakeReader(c.setup.system), memory: db, wallNow: () => now, log });
    const answers: ToolAnswer[] = [];
    const usages: TokenUsage[] = [];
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
      if (message.type === 'usage') usages.push(message.usage);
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
        getKey: keyRead,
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
              tool: message.name,
              step: message.step,
              status: handled.trace.status,
              text: handled.reply.text,
            });
          }
          return handled;
        },
      },
      meter: createUsageMeter(db),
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
    });
    loop.start();

    const turns: TurnRecord[] = [];
    for (const [index, turn] of c.turns.entries()) {
      if (turn.newChat) chat.newChat();
      const state = { turn, index, calls: [] as ModelCall[], problems: [] as string[] };
      current = state;
      const answersFrom = answers.length;
      const usageFrom = usages.length;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = new Promise<Stream | undefined>((resolve) => {
        ended = resolve;
        timer = setTimeout(() => {
          resolve(undefined);
        }, TURN_WAIT_MS);
      });
      const trigger = triggerOf(turn);
      const ack = chat.start(`req-${String(index)}`, trigger);
      const stream = ack.accepted ? await end : undefined;
      clearTimeout(timer);
      ended = undefined;
      if (ack.accepted && stream === undefined) state.problems.push('the turn never ended');
      // Let the last port hops settle (a late `usage` after `done` is not expected, but it would be counted).
      await new Promise((resolve) => setImmediate(resolve));
      const usage = usages.slice(usageFrom);
      turns.push({
        index,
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
        costMicroUsd: usage.reduce((sum, u) => sum + stepCostMicroUsd(target.preset, u), 0),
        userText: trigger.kind === 'message' ? trigger.text : t(CHIP_TEXT[trigger.chip]),
        problems: state.problems,
      });
    }
    current = undefined;
    chat.dispose();
    host.dispose();
    return { mode, preset: target.preset, turns, line: (key) => (isMessageKey(key) ? t(key) : '') };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
