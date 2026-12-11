// M2-03 content integrity: the AI numbers, the provider presets (dated prices, tiers) and the reply actions (every body
// animation they name exists in every built-in pack). Prices and ids are dated data (SPEC §6.3, plan M2-00 result).
// Tests that merely restate a literal are left out; the few that stay pin an owner decision and say so.
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { turnEstimate } from '../../../src/core/ai/turn.ts';
import { CI_LOG_LABELS, ciLogBlock } from '../../../src/main/ai/ci-log.ts';
import { buildUserMessage } from '../../../src/main/ai/prompt.ts';
import { AI_WORKER_LIMITS, DATA_BLOCK_RESERVE, PROMPT_FRAME_RESERVE } from '../../../src/shared/limits.ts';
import { AI_ACTION_FALLBACK, AI_ACTIONS, CHAT_BODY, CHAT_EMOTIONS, NEUTRAL } from '../../../src/content/ai-actions.ts';
import {
  AI_UNLOAD_IDLE_MS,
  AI_WORKER_RESTARTS,
  CHAT_KEEP_HIDDEN_MS,
  CHAT_SEND_RATE,
  CLIPBOARD_MAX,
  DAILY_BUDGET_MIN,
  DAILY_TOKEN_BUDGET,
  HISTORY_KEEP_DAYS,
  HISTORY_MAX_TOKENS,
  HISTORY_ROWS_MAX,
  BUILTIN_TOOL_TURN_CAPS,
  MCP_LIMITS,
  MEASURED_HINT_MIN_MESSAGES,
  MEMORY_FACTS,
  SAY_MAX,
  STABLE_PREFIX_TOKENS_EST,
  STEP_CAP,
  STREAM_COALESCE_HZ,
  TOOL_RESULT_MAX,
  TOP_SAMPLE_MS,
  TURN_TIMEOUT_MS,
  UNTRUSTED_BLOCK_MAX,
  USER_MESSAGE_MAX,
} from '../../../src/content/ai.ts';
import { CI_ATTACHMENT_LABELS_MAX, CI_LOG_TAIL_MAX, CI_NAME_MAX } from '../../../src/content/dev.ts';
import { DEFAULT_PRESET, PRESET_IDS, PROVIDER_PRESETS, type PriceTier } from '../../../src/content/providers.ts';
import { loadRegistry } from '../../../src/main/characters/registry.ts';
import { builtinPackId, type Manifest } from '../../../src/shared/pack.ts';
import { destinationOf, isLoopbackDestination } from '../../../src/shared/ai-worker.ts';
import en from '../../../src/i18n/locales/en.json';
import uk from '../../../src/i18n/locales/uk.json';
import { ROSTER, writeBuiltinPacks } from '../../fixtures/builtin-packs.ts';

const positiveInt = (n: number): boolean => Number.isInteger(n) && n > 0;

/**
 * The largest latest-message text a turn reserves for, by its parts (M2-15 review): the typed text, the memory block
 * (its body cap + frame), the section labels and state summary (`PROMPT_FRAME_RESERVE`); the clipboard block apart.
 */
const MESSAGE_CHARS_MAX = USER_MESSAGE_MAX + UNTRUSTED_BLOCK_MAX + DATA_BLOCK_RESERVE + PROMPT_FRAME_RESERVE;
const ATTACHMENT_CHARS_MAX = CLIPBOARD_MAX + DATA_BLOCK_RESERVE;

/** The reserved worst-case built-in turn: core `turnEstimate` over the bounds above and a full history. */
const worstBuiltinTurn = (): number =>
  turnEstimate({
    historyTokens: HISTORY_MAX_TOKENS,
    messageChars: MESSAGE_CHARS_MAX,
    attachmentChars: ATTACHMENT_CHARS_MAX,
    maxSteps: STEP_CAP.builtin,
  }).total;

/** Indexing that fails the test instead of yielding `undefined` (no `?? 0` fallbacks). */
const at = <T>(items: readonly T[], i: number): T => {
  const item = items[i];
  if (item === undefined) throw new Error(`index ${String(i)} out of ${String(items.length)}`);
  return item;
};

describe('content/ai.ts numbers (M2-03)', () => {
  // Pins an owner decision (D-44, was 100k in D-41): the default daily budget.
  it('the daily budget is 500k tokens (D-44)', () => {
    expect(DAILY_TOKEN_BUDGET).toBe(500_000);
  });

  it('every limit is a positive integer', () => {
    const all = [
      CLIPBOARD_MAX,
      SAY_MAX,
      USER_MESSAGE_MAX,
      UNTRUSTED_BLOCK_MAX,
      TOOL_RESULT_MAX,
      TURN_TIMEOUT_MS,
      STEP_CAP.builtin,
      STEP_CAP.mcp,
      HISTORY_MAX_TOKENS,
      STABLE_PREFIX_TOKENS_EST,
      HISTORY_KEEP_DAYS,
      MEMORY_FACTS.min,
      MEMORY_FACTS.max,
      MEMORY_FACTS.textMax,
      MEMORY_FACTS.storedMax,
      BUILTIN_TOOL_TURN_CAPS.calls,
      BUILTIN_TOOL_TURN_CAPS.remember,
      CHAT_KEEP_HIDDEN_MS,
      AI_UNLOAD_IDLE_MS,
      AI_WORKER_RESTARTS.max,
      AI_WORKER_RESTARTS.windowMs,
      TOP_SAMPLE_MS,
      MEASURED_HINT_MIN_MESSAGES,
      CHAT_SEND_RATE.burst,
      CHAT_SEND_RATE.perMinute,
      STREAM_COALESCE_HZ,
      ...Object.values(MCP_LIMITS),
    ];
    for (const n of all) expect(positiveInt(n), String(n)).toBe(true);
  });

  // Pins the numbers ADR 013 names (the step caps are §4, the rest §3 and the lifecycle section).
  it('the ADR 013 numbers are the documented ones', () => {
    expect(STEP_CAP).toEqual({ builtin: 4, mcp: 6 });
    expect(MCP_LIMITS).toMatchObject({
      callsPerTurn: 8,
      callsPerServerPerMin: 30,
      toolsOffered: 20,
      serversConfigured: 8,
      serversRunning: 4,
      messageBytes: 1_000_000,
      stderrBytes: 64 * 1024,
      toolNameMax: 64,
      crashRestartsMax: 3,
      crashRestartWindowMs: 10 * 60_000,
      rssSampleMs: 30_000,
      rssMaxMb: 512,
    });
  });

  // Pins SPEC §6.5 «3–7 facts about the user»: `max` is what a prompt holds; `min` documents the SPEC range (no logic
  // reads it: fewer stored facts are all used).
  it('memory facts: the SPEC §6.5 range of 3–7, within what is stored', () => {
    expect([MEMORY_FACTS.min, MEMORY_FACTS.max]).toEqual([3, 7]);
    expect(MEMORY_FACTS.max).toBeLessThanOrEqual(MEMORY_FACTS.storedMax);
  });

  // M4-15: the re-measured stable prefix (3 000, was a 1 500 guess) makes the worst-case built-in turn ≈ 52.7k, so the
  // D-44 default admits 9 of them (was 10). Flagged for the owner (plan M4-15 row); the typical turn is unchanged.
  it('the default budget admits at least 9 worst-case built-in turns (core turnEstimate, content limits)', () => {
    expect(Math.floor(DAILY_TOKEN_BUDGET / worstBuiltinTurn())).toBeGreaterThanOrEqual(9);
    const perStep = STABLE_PREFIX_TOKENS_EST + HISTORY_MAX_TOKENS;
    // And one prompt stays far below the Haiku tier boundary (F9: tier 2 prices are 5×).
    const boundary = at(PROVIDER_PRESETS.haiku.prices.tiers, 0).upToPromptTokens;
    if (boundary === null) throw new Error('tier 1 must have an upper bound');
    expect(perStep * 10).toBeLessThanOrEqual(boundary);
  });

  it('a full history read plus the new user message fits one port turn', () => {
    expect(HISTORY_ROWS_MAX + 1).toBeLessThanOrEqual(AI_WORKER_LIMITS.messagesMax);
  });

  // M2-15 review: the bounds are checked against the real `buildUserMessage` output, with facts that escape ×5 (four
  // fill the memory block) and a clipboard that overflows its cap.
  it('the reserved message bounds cover the largest real latest message', () => {
    const largest = buildUserMessage({
      text: 'm'.repeat(USER_MESSAGE_MAX),
      facts: Array.from({ length: MEMORY_FACTS.max }, (_, i) => String(i).padEnd(MEMORY_FACTS.textMax, '&')),
      clipboard: '<&'.repeat(CLIPBOARD_MAX),
      state: { moodBand: 'low', now: Date.UTC(2026, 11, 2, 13), tzOffsetMin: 0 },
    });
    expect(largest.messageChars).toBeLessThanOrEqual(MESSAGE_CHARS_MAX);
    expect(largest.attachmentChars).toBeLessThanOrEqual(ATTACHMENT_CHARS_MAX);
    // and the real case is close to the bound (the memory block is full), so the bound is not a loose guess
    expect(largest.messageChars).toBeGreaterThan(MESSAGE_CHARS_MAX - DATA_BLOCK_RESERVE - PROMPT_FRAME_RESERVE);
    const real = turnEstimate({
      historyTokens: HISTORY_MAX_TOKENS,
      messageChars: largest.messageChars,
      attachmentChars: largest.attachmentChars,
      maxSteps: STEP_CAP.builtin,
    }).total;
    expect(real).toBeLessThanOrEqual(worstBuiltinTurn());
  });

  // M4-06 review: the «Чому червоний?» attachment (workflow / job / step names, their labels and the log tail, one
  // `ci-log` block) must fit the attachment block `DAILY_BUDGET_MIN` is derived from, or every `explain-ci` at the
  // minimum budget plans as over budget.
  it('the worst-case CI failure attachment fits the clipboard block the budget floor assumes', () => {
    const ciBody = CI_LOG_TAIL_MAX + 3 * CI_NAME_MAX + CI_ATTACHMENT_LABELS_MAX;
    expect(ciBody).toBeLessThanOrEqual(CLIPBOARD_MAX);
    expect(ciBody + DATA_BLOCK_RESERVE).toBeLessThanOrEqual(ATTACHMENT_CHARS_MAX);
  });

  // M4-15: the real `ci-log` block (`ai/ci-log.ts`), worst cases: the longest names and tail, and text that escaping
  // grows 5× (`&` → `&amp;`). The labels fit their allowance; the block never exceeds the attachment block, is never
  // cut at its end (the oldest log lines go instead), and the tail's last line survives.
  it('the real ci-log block fits the attachment block uncut, whatever the names and the tail hold', () => {
    const labels = Object.values(CI_LOG_LABELS).reduce((sum, label) => sum + label.length, 0) + 4; // 4 line breaks
    expect(labels).toBeLessThanOrEqual(CI_ATTACHMENT_LABELS_MAX);
    const name = (c: string) => c.repeat(CI_NAME_MAX);
    for (const fill of ['x', '&', '<']) {
      const tail = `${`${fill.repeat(99)}\n`.repeat(CI_LOG_TAIL_MAX / 100 - 1)}LAST LINE`;
      const block = ciLogBlock({ workflow: name(fill), job: name(fill), step: name(fill), log: tail });
      expect(block.length).toBeLessThanOrEqual(ATTACHMENT_CHARS_MAX);
      expect(block.startsWith('<data kind="ci-log">\n')).toBe(true);
      expect(block.endsWith('LAST LINE\n</data>')).toBe(true);
      const message = buildUserMessage({
        text: 'x',
        ciFailure: { workflow: name(fill), job: name(fill), step: name(fill), log: tail },
        facts: [],
        state: { moodBand: 'mid', now: 0, tzOffsetMin: 0 },
      });
      expect(message.attachmentChars).toBe(block.length);
    }
  });

  it('the budget floor admits one worst-case built-in turn with little slack and stays below the default', () => {
    const worst = worstBuiltinTurn();
    expect(DAILY_BUDGET_MIN).toBeGreaterThanOrEqual(worst);
    expect(DAILY_BUDGET_MIN - worst).toBeLessThan(1_000); // the smallest round thousand above it
    expect(DAILY_BUDGET_MIN).toBeLessThanOrEqual(DAILY_TOKEN_BUDGET);
  });

  it('the bubble window is dropped long before the worker is unloaded, and the unload is minutes, not seconds', () => {
    expect(CHAT_KEEP_HIDDEN_MS).toBeLessThan(AI_UNLOAD_IDLE_MS);
    expect(AI_UNLOAD_IDLE_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });

  it('a stream is coalesced to a sane rate and a turn outlives a slow local model', () => {
    expect(STREAM_COALESCE_HZ).toBeLessThanOrEqual(30);
    expect(TURN_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });
});

const tiersAscending = (tiers: readonly PriceTier[]): boolean =>
  tiers.every((t, i) => {
    if (i === tiers.length - 1) return t.upToPromptTokens === null;
    const next = at(tiers, i + 1);
    return t.upToPromptTokens !== null && (next.upToPromptTokens ?? Infinity) > t.upToPromptTokens;
  });

describe('content/providers.ts (M2-03, D-25, D-36)', () => {
  // Pins an owner decision (D-36): nothing pre-selected; «recommended» = Haiku (cloud) and Ollama (free / private).
  it('nothing is pre-selected; recommended is exactly Haiku and Ollama; OpenAI-compatible is advanced (D-36)', () => {
    expect(DEFAULT_PRESET).toBeNull();
    expect(PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].recommended).sort()).toEqual(['haiku', 'ollama']);
    expect(PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].advanced)).toEqual(['openai-compatible']);
  });

  describe.each(['haiku', 'opus'] as const)('%s price table', (id) => {
    it('is dated, positive and ascending by tier', () => {
      const { prices } = PROVIDER_PRESETS[id];
      expect(prices.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(prices.asOf))).toBe(false);
      expect(prices.tiers.length).toBeGreaterThan(0);
      for (const t of prices.tiers) {
        for (const p of [t.in, t.out, t.cacheRead, t.cacheWrite]) expect(p).toBeGreaterThan(0);
        expect(t.cacheRead).toBeLessThan(t.in);
        expect(t.out).toBeGreaterThan(t.in);
      }
      expect(tiersAscending(prices.tiers)).toBe(true);
      // The prices never go down as the prompt grows.
      for (let i = 1; i < prices.tiers.length; i += 1) {
        expect(at(prices.tiers, i).in).toBeGreaterThanOrEqual(at(prices.tiers, i - 1).in);
      }
    });
  });

  // Pins the dated price snapshot (platform.claude.com, 2026-12-01, USD per 1M tokens): a price change is a deliberate edit.
  it('the dated price snapshot of 2026-12-01', () => {
    expect(PROVIDER_PRESETS.haiku.prices.asOf).toBe('2026-12-01');
    expect(PROVIDER_PRESETS.haiku.prices.tiers).toEqual([
      { upToPromptTokens: 100_000, in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      { upToPromptTokens: null, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    ]);
    expect(PROVIDER_PRESETS.opus.prices.tiers).toEqual([
      { upToPromptTokens: null, in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
    ]);
  });

  // M2-10/11 review follow-up: the disclosure ack is compared with the cloud preset's destination (`===`), so it must be
  // exactly what `destinationOf` gives for the SDK endpoint — and never loopback (that would skip the ack).
  it.each(['haiku', 'opus'] as const)('%s destination is an https origin as destinationOf gives it', (id) => {
    const { destination } = PROVIDER_PRESETS[id];
    expect(destination).toBe('https://api.anthropic.com');
    expect(destinationOf(destination)).toBe(destination);
    expect(destinationOf(`${destination}/v1`)).toBe(destination);
    expect(isLoopbackDestination(destination)).toBe(false);
  });

  it('the Ollama default endpoint is loopback; per-model entries are lowercase model names', () => {
    const ollama = PROVIDER_PRESETS.ollama;
    expect(isLoopbackDestination(ollama.defaultBaseUrl)).toBe(true);
    for (const name of [...ollama.nativeModels, ...Object.keys(ollama.think.models)]) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9._:/-]*$/);
    }
  });

  it('Ollama: the [emotion] tag and no thinking unless a model is listed (M2-14 review)', () => {
    expect(PROVIDER_PRESETS.ollama.structured).toBe('tag');
    expect(PROVIDER_PRESETS.ollama.think.default).toBe(false);
  });

  it('an unpriced preset never claims a cost: no price table on local / custom', () => {
    expect('prices' in PROVIDER_PRESETS.ollama).toBe(false);
    expect('prices' in PROVIDER_PRESETS['openai-compatible']).toBe(false);
    expect('hint' in PROVIDER_PRESETS.ollama).toBe(false);
  });

  describe('cost hints', () => {
    const haiku = PROVIDER_PRESETS.haiku;
    const tier1 = at(haiku.prices.tiers, 0);

    it('the Haiku monthly figure is an upper bound derived from the default budget (500k tokens a day for 30 days, all output)', () => {
      const hint = haiku.hint;
      expect(hint.kind).toBe('usd');
      const worstCase = ((DAILY_TOKEN_BUDGET * 30) / 1_000_000) * tier1.out;
      expect(hint.monthlyMaxUsd).toBeCloseTo(worstCase, 10);
      expect(hint.monthlyMaxUsd).toBeCloseTo(7.5, 10);
    });

    it('the per-message estimate is below the cost of one full-history step billed as output', () => {
      const hint = haiku.hint;
      const stepTokens = STABLE_PREFIX_TOKENS_EST + HISTORY_MAX_TOKENS;
      expect(hint.perMessageUsd).toBeGreaterThan(0);
      expect(hint.perMessageUsd).toBeLessThan((stepTokens * tier1.out) / 1_000_000);
    });

    it('the Opus relative hint is within 10 % of the output price ratio', () => {
      const hint = PROVIDER_PRESETS.opus.hint;
      expect(hint.kind).toBe('relative');
      const ratio = at(PROVIDER_PRESETS.opus.prices.tiers, 0).out / tier1.out;
      expect(Math.abs(hint.timesHaiku - ratio) / ratio).toBeLessThanOrEqual(0.1);
    });

    it('the OpenAI-compatible preset points at a «check your provider’s prices» hint key that exists in both locales', () => {
      const key = PROVIDER_PRESETS['openai-compatible'].hintKey;
      expect(Object.hasOwn(uk, key)).toBe(true);
      expect(Object.hasOwn(en, key)).toBe(true);
    });
  });

  // Pins the F9 spike finding: effort low with adaptive thinking on, and no sampling params (they are rejected).
  it('F9: Haiku and Opus run at effort low and never set sampling params', () => {
    for (const id of ['haiku', 'opus'] as const) {
      const options = PROVIDER_PRESETS[id].options;
      expect(options).toMatchObject({ effort: 'low', cache: true });
      for (const banned of ['temperature', 'top_p', 'topP', 'top_k', 'topK', 'thinking']) {
        expect(Object.hasOwn(options, banned), `${id}.${banned}`).toBe(false);
      }
    }
  });

  it('the only default endpoint is Ollama’s, and it is loopback', () => {
    expect(new URL(PROVIDER_PRESETS.ollama.defaultBaseUrl).hostname).toBe('127.0.0.1');
    expect('defaultBaseUrl' in PROVIDER_PRESETS.haiku).toBe(false);
    expect('defaultBaseUrl' in PROVIDER_PRESETS.opus).toBe(false);
    expect('defaultBaseUrl' in PROVIDER_PRESETS['openai-compatible']).toBe(false);
  });
});

describe('content/ai-actions.ts (M2-03, plan Design → Content)', () => {
  it('every hold is a positive number of ms', () => {
    for (const a of Object.values(AI_ACTIONS)) expect(positiveInt(a.holdMs)).toBe(true);
  });

  it('the fallback action shows an anim no other action uses (so it is never the pose already shown)', () => {
    const fallback = AI_ACTIONS[AI_ACTION_FALLBACK].anim;
    const others = Object.entries(AI_ACTIONS).filter(([id]) => id !== AI_ACTION_FALLBACK);
    for (const [id, action] of others) expect(action.anim, `${id} shares the fallback anim`).not.toBe(fallback);
  });

  let packsDir = '';
  let registry: ReturnType<typeof loadRegistry>;
  beforeAll(() => {
    packsDir = writeBuiltinPacks();
    registry = loadRegistry(packsDir);
  }, 60_000); // renders all 8 packs; slow under a loaded `pnpm test`
  afterAll(() => {
    if (packsDir) rmSync(packsDir, { recursive: true, force: true });
  });

  const manifestOf = (rosterId: string): Manifest => {
    const pack = registry.packs.get(builtinPackId(rosterId));
    if (!pack) throw new Error(`no pack for ${rosterId}: ${registry.errors.join('; ')}`);
    return pack.manifest;
  };

  describe.each(ROSTER)('pixmates.%s', (id) => {
    it('every action anim is present in every built pack manifest (actions and chat body)', () => {
      const m = manifestOf(id);
      const names = [...Object.values(AI_ACTIONS).map((a) => a.anim), ...Object.values(CHAT_BODY)];
      for (const anim of names) expect(Object.hasOwn(m.animations, anim), `${id} lacks ${anim}`).toBe(true);
    });

    it('every chat emotion but neutral is an emotion and an animation of the built pack', () => {
      const m = manifestOf(id);
      for (const emotion of CHAT_EMOTIONS.filter((name) => name !== NEUTRAL)) {
        expect(m.emotions, `${id} emotions`).toContain(emotion);
        expect(Object.hasOwn(m.animations, emotion), `${id} lacks ${emotion}`).toBe(true);
      }
    });
  });
});
