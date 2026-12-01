// M2-03 content integrity: the AI numbers, the provider presets (dated prices, tiers) and the reply actions (every body
// animation they name exists in every built-in pack). Prices and ids are dated data (SPEC §6.3, plan M2-00 result).
import { describe, expect, it } from 'vitest';
import { AI_ACTIONS, CHAT_BODY } from '../../../src/content/ai-actions.ts';
import {
  AI_UNLOAD_IDLE_MS,
  AI_WORKER_RESTARTS,
  CHAT_KEEP_HIDDEN_MS,
  CHAT_SEND_RATE,
  CLIPBOARD_MAX,
  DAILY_TOKEN_BUDGET,
  HISTORY_KEEP_DAYS,
  HISTORY_MAX_TOKENS,
  MCP_LIMITS,
  MEASURED_HINT_MIN_MESSAGES,
  MEMORY_FACTS,
  SAY_MAX,
  STEP_CAP,
  STREAM_COALESCE_HZ,
  TOOL_RESULT_MAX,
  TOP_SAMPLE_MS,
  TURN_TIMEOUT_MS,
  UNTRUSTED_BLOCK_MAX,
  USER_MESSAGE_MAX,
} from '../../../src/content/ai.ts';
import { DEFAULT_PRESET, PRESET_IDS, PROVIDER_PRESETS, type PriceTier } from '../../../src/content/providers.ts';
import { loadRegistry } from '../../../src/main/characters/registry.ts';
import { builtinPackId, type Manifest } from '../../../src/shared/pack.ts';
import { ROSTER, writeBuiltinPacks } from '../../fixtures/builtin-packs.ts';

const positiveInt = (n: number): boolean => Number.isInteger(n) && n > 0;

describe('content/ai.ts numbers (M2-03)', () => {
  it('the daily budget is 100k tokens (D-41)', () => {
    expect(DAILY_TOKEN_BUDGET).toBe(100_000);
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
      HISTORY_KEEP_DAYS,
      MEMORY_FACTS.min,
      MEMORY_FACTS.max,
      MEMORY_FACTS.textMax,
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

  it('step caps follow SPEC §6.4 / ADR 013 (4 built-in, 6 with MCP)', () => {
    expect(STEP_CAP).toEqual({ builtin: 4, mcp: 6 });
  });

  it('memory facts are 3–7', () => {
    expect(MEMORY_FACTS.min).toBe(3);
    expect(MEMORY_FACTS.max).toBe(7);
  });

  it('the ADR 013 MCP limits are the documented ones', () => {
    expect(MCP_LIMITS.callsPerTurn).toBe(8);
    expect(MCP_LIMITS.callsPerServerPerMin).toBe(30);
    expect(MCP_LIMITS.toolsOffered).toBe(20);
    expect(MCP_LIMITS.serversConfigured).toBe(8);
    expect(MCP_LIMITS.serversRunning).toBe(4);
    expect(MCP_LIMITS.messageBytes).toBe(1_000_000);
    expect(MCP_LIMITS.stderrBytes).toBe(64 * 1024);
  });

  it('the history trim keeps every prompt far below the Haiku 100k tier (F9) and the budget covers many turns', () => {
    expect(HISTORY_MAX_TOKENS * 10).toBeLessThanOrEqual(100_000);
    expect(DAILY_TOKEN_BUDGET).toBeGreaterThanOrEqual(HISTORY_MAX_TOKENS * 10);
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
    const last = i === tiers.length - 1;
    if (last) return t.upToPromptTokens === null;
    const next = tiers[i + 1];
    return (
      t.upToPromptTokens !== null && next !== undefined && (next.upToPromptTokens ?? Infinity) > t.upToPromptTokens
    );
  });

describe('content/providers.ts (M2-03, D-25, D-36)', () => {
  it('has the four presets and nothing pre-selected', () => {
    expect([...PRESET_IDS].sort()).toEqual(['haiku', 'ollama', 'openai-compatible', 'opus']);
    expect(Object.keys(PROVIDER_PRESETS).sort()).toEqual([...PRESET_IDS].sort());
    expect(DEFAULT_PRESET).toBeNull();
  });

  it('«recommended» is exactly Haiku (cloud) and Ollama (free / private); OpenAI-compatible is advanced', () => {
    const recommended = PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].recommended);
    expect(recommended.sort()).toEqual(['haiku', 'ollama']);
    expect(PROVIDER_PRESETS.haiku.kind).toBe('cloud');
    expect(PROVIDER_PRESETS.ollama.kind).toBe('local');
    expect(PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].advanced)).toEqual(['openai-compatible']);
  });

  it('the Anthropic ids are the verified 2026-12-01 ones, as data', () => {
    expect(PROVIDER_PRESETS.haiku.modelId).toBe('claude-haiku-5-5');
    expect(PROVIDER_PRESETS.opus.modelId).toBe('claude-opus-5-5');
    expect(PROVIDER_PRESETS.ollama.modelId).toBeNull();
    expect(PROVIDER_PRESETS['openai-compatible'].modelId).toBeNull();
  });

  describe.each(['haiku', 'opus'] as const)('%s price table', (id) => {
    const preset = PROVIDER_PRESETS[id];
    it('is dated, positive and ascending by tier', () => {
      const { prices } = preset;
      expect(prices.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(prices.asOf))).toBe(false);
      expect(prices.tiers.length).toBeGreaterThan(0);
      for (const t of prices.tiers) {
        for (const p of [t.in, t.out, t.cacheRead, t.cacheWrite]) expect(p).toBeGreaterThan(0);
        expect(t.cacheRead).toBeLessThan(t.in);
        expect(t.out).toBeGreaterThan(t.in);
      }
      expect(tiersAscending(prices.tiers)).toBe(true);
      // Within the tier list the prices never go down as the prompt grows.
      for (let i = 1; i < prices.tiers.length; i += 1) {
        expect(prices.tiers[i]?.in ?? 0).toBeGreaterThanOrEqual(prices.tiers[i - 1]?.in ?? 0);
      }
    });
  });

  it('Haiku 5.5 prices match the pricing page of 2026-12-01 (USD / MTok), two tiers split at 100k prompt tokens', () => {
    const preset = PROVIDER_PRESETS.haiku;
    expect(preset.prices.asOf).toBe('2026-12-01');
    expect(preset.prices.tiers).toEqual([
      { upToPromptTokens: 100_000, in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      { upToPromptTokens: null, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    ]);
  });

  it('Opus 5.5 prices match the pricing page of 2026-12-01', () => {
    const preset = PROVIDER_PRESETS.opus;
    expect(preset.prices.tiers).toEqual([{ upToPromptTokens: null, in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }]);
  });

  it('local presets carry no price table; an unpriced preset never claims a cost', () => {
    expect(PROVIDER_PRESETS.ollama.kind).toBe('local');
    expect('prices' in PROVIDER_PRESETS.ollama).toBe(false);
    expect('prices' in PROVIDER_PRESETS['openai-compatible']).toBe(false);
  });

  it('the Haiku hint is the SPEC §6.3 one and Opus is called ≈ 40× dearer', () => {
    expect(PROVIDER_PRESETS.haiku.hint).toMatchObject({ perMessageUsd: 0.0005, monthlyUsd: { min: 1.5, max: 5 } });
    expect(PROVIDER_PRESETS.opus.hint).toMatchObject({ timesHaiku: 40 });
  });

  it('F9: Haiku and Opus run at effort low (adaptive thinking stays on) and never set sampling params', () => {
    for (const id of ['haiku', 'opus'] as const) {
      const options = PROVIDER_PRESETS[id].options;
      expect(options).toMatchObject({ effort: 'low', cache: true });
      for (const banned of ['temperature', 'top_p', 'topP', 'top_k', 'topK', 'thinking']) {
        expect(Object.hasOwn(options, banned), `${id}.${banned}`).toBe(false);
      }
    }
  });

  it('structured output: native on Anthropic / Ollama, the tag fallback on generic OpenAI-compatible', () => {
    expect(PROVIDER_PRESETS.haiku.structured).toBe('native');
    expect(PROVIDER_PRESETS.opus.structured).toBe('native');
    expect(PROVIDER_PRESETS.ollama.structured).toBe('native');
    expect(PROVIDER_PRESETS['openai-compatible'].structured).toBe('tag');
  });

  it('only Ollama has a default endpoint, and it is loopback', () => {
    expect(PROVIDER_PRESETS.ollama.defaultBaseUrl).toBe('http://127.0.0.1:11434');
    expect(PROVIDER_PRESETS.haiku.defaultBaseUrl).toBeNull();
    expect(PROVIDER_PRESETS['openai-compatible'].defaultBaseUrl).toBeNull();
  });
});

describe('content/ai-actions.ts (M2-03, plan Design → Content)', () => {
  it('maps wave → wave, jump → happy, point_at_chat → talk toward the chat side', () => {
    expect(AI_ACTIONS.wave.anim).toBe('wave');
    expect(AI_ACTIONS.jump.anim).toBe('happy');
    expect(AI_ACTIONS.point_at_chat).toMatchObject({ anim: 'talk', facing: 'chat' });
  });

  it('every hold is a positive number of ms', () => {
    for (const a of Object.values(AI_ACTIONS)) expect(positiveInt(a.holdMs)).toBe(true);
  });

  const registry = loadRegistry(writeBuiltinPacks());
  const manifestOf = (rosterId: string): Manifest => {
    const pack = registry.packs.get(builtinPackId(rosterId));
    if (!pack) throw new Error(`no pack for ${rosterId}: ${registry.errors.join('; ')}`);
    return pack.manifest;
  };

  describe.each(ROSTER)('pixmates.%s', (id) => {
    it('has every animation a reply action and the chat body use', () => {
      const m = manifestOf(id);
      const names = [...Object.values(AI_ACTIONS).map((a) => a.anim), ...Object.values(CHAT_BODY)];
      for (const anim of names) expect(Object.hasOwn(m.animations, anim), `${id} lacks ${anim}`).toBe(true);
    });
  });
});
