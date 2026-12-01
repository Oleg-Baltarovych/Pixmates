// M2-08 (plan M2 Design → Shared, F9): the cost of a step from its token usage, in micro-USD. AI SDK 7 reports
// `inputTokens` as the total (cache reads and writes included) and `outputTokens` as the total (reasoning included), so
// the cached part is priced at its own rate, never on top of the full input, and reasoning is billed as output once.
import { describe, expect, it } from 'vitest';
import { PROVIDER_PRESETS, type PriceTable } from '../../../src/content/providers.ts';
import { parseWorkerToMain } from '../../../src/shared/ai-worker.ts';
import { costOf, fromSdkUsage, type TokenUsage } from '../../../src/shared/cost.ts';
import { AI_WORKER_LIMITS } from '../../../src/shared/limits.ts';

const HAIKU = PROVIDER_PRESETS.haiku.prices;
const usage = (u: Partial<TokenUsage>): TokenUsage => ({
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  ...u,
});

describe('fromSdkUsage (AI SDK 7 LanguageModelUsage → TokenUsage)', () => {
  it('keeps the totals and the cache / reasoning details', () => {
    expect(
      fromSdkUsage({
        inputTokens: 1_800,
        inputTokenDetails: { noCacheTokens: 300, cacheReadTokens: 1_500, cacheWriteTokens: 0 },
        outputTokens: 250,
        outputTokenDetails: { textTokens: 150, reasoningTokens: 100 },
      }),
    ).toEqual({
      inputTokens: 1_800,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 0,
      outputTokens: 250,
      reasoningTokens: 100,
    });
  });

  it('missing totals are rebuilt from the details', () => {
    expect(
      fromSdkUsage({
        inputTokenDetails: { noCacheTokens: 300, cacheReadTokens: 1_500, cacheWriteTokens: 200 },
        outputTokenDetails: { textTokens: 150, reasoningTokens: 100 },
      }),
    ).toEqual({
      inputTokens: 2_000,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 200,
      outputTokens: 250,
      reasoningTokens: 100,
    });
  });

  it('nothing reported → zeros', () => {
    expect(fromSdkUsage({})).toEqual(usage({}));
  });

  it.each([
    ['negative', -5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ])('a %s count reads as 0', (_name, n) => {
    expect(fromSdkUsage({ inputTokens: n, outputTokens: n })).toEqual(usage({}));
  });

  it('fractions are rounded up (never under-count)', () => {
    expect(fromSdkUsage({ inputTokens: 10.2, outputTokens: 0.5 })).toMatchObject({ inputTokens: 11, outputTokens: 1 });
  });

  it('details larger than the total are clamped to it', () => {
    const u = fromSdkUsage({
      inputTokens: 100,
      inputTokenDetails: { cacheReadTokens: 90, cacheWriteTokens: 50 },
      outputTokens: 10,
      outputTokenDetails: { reasoningTokens: 40 },
    });
    expect(u.cacheReadTokens + u.cacheWriteTokens).toBeLessThanOrEqual(u.inputTokens);
    expect(u.reasoningTokens).toBeLessThanOrEqual(u.outputTokens);
  });

  it('absurd counts are clamped to the port bound, so the usage message always passes the contract', () => {
    const max = AI_WORKER_LIMITS.tokensMax;
    const u = fromSdkUsage({
      inputTokenDetails: { noCacheTokens: 1e12, cacheReadTokens: 1e12, cacheWriteTokens: 1e12 },
      outputTokenDetails: { textTokens: 1e12, reasoningTokens: 1e12 },
    });
    expect(u.inputTokens).toBe(max);
    expect(u.outputTokens).toBe(max);
    expect(u.reasoningTokens).toBe(max);
    expect(u.cacheReadTokens + u.cacheWriteTokens).toBeLessThanOrEqual(max);
    expect(fromSdkUsage({ inputTokens: 1e15, outputTokens: 1e15 })).toMatchObject({
      inputTokens: max,
      outputTokens: max,
    });
    expect(parseWorkerToMain({ type: 'usage', id: 't', step: 0, usage: u })).toBeDefined();
  });
});

describe('costOf (micro-USD)', () => {
  it('prices uncached input and output at the tier-1 rates', () => {
    // 1 000 × $0.10/M + 200 × $0.50/M = 100 + 100 µUSD.
    expect(costOf(usage({ inputTokens: 1_000, outputTokens: 200 }), HAIKU)).toBeCloseTo(200, 9);
  });

  it('cache reads and writes are part of inputTokens and priced once, at their own rates', () => {
    // 2 000 in = 300 uncached + 1 500 read + 200 written: 300 × 0.1 + 1 500 × 0.01 + 200 × 0.125 = 30 + 15 + 25.
    const cached = usage({ inputTokens: 2_000, cacheReadTokens: 1_500, cacheWriteTokens: 200 });
    expect(costOf(cached, HAIKU)).toBeCloseTo(70, 9);
    expect(costOf(cached, HAIKU)).toBeLessThan(costOf(usage({ inputTokens: 2_000 }), HAIKU) ?? 0);
  });

  it('reasoning is billed as output, inside outputTokens, not added again', () => {
    const withReasoning = usage({ outputTokens: 1_000, reasoningTokens: 600 });
    expect(costOf(withReasoning, HAIKU)).toBeCloseTo(500, 9);
    expect(costOf(withReasoning, HAIKU)).toBe(costOf(usage({ outputTokens: 1_000 }), HAIKU));
  });

  it('the tier is chosen by the whole prompt (cached tokens included)', () => {
    // At the tier-1 bound: tier 1. One token over, though most of it is a cache read: tier 2 (5×).
    expect(costOf(usage({ inputTokens: 100_000 }), HAIKU)).toBeCloseTo(10_000, 6);
    expect(costOf(usage({ inputTokens: 100_001, cacheReadTokens: 100_000 }), HAIKU)).toBeCloseTo(
      1 * 0.5 + 100_000 * 0.05,
      6,
    );
    expect(costOf(usage({ inputTokens: 100_001, outputTokens: 1_000 }), HAIKU)).toBeCloseTo(
      100_001 * 0.5 + 1_000 * 2.5,
      6,
    );
  });

  it('a single open-ended tier prices any prompt', () => {
    const opus = PROVIDER_PRESETS.opus.prices;
    expect(costOf(usage({ inputTokens: 1_000_000, outputTokens: 1_000 }), opus)).toBeCloseTo(4_000_000 + 20_000, 3);
  });

  it('a table whose last tier is bounded uses the last tier beyond it (never free)', () => {
    const bounded: PriceTable = {
      asOf: '2026-12-01',
      tiers: [{ upToPromptTokens: 10, in: 1, out: 2, cacheRead: 0, cacheWrite: 0 }],
    };
    expect(costOf(usage({ inputTokens: 20, outputTokens: 1 }), bounded)).toBe(22);
  });

  it('an empty table cannot price anything → undefined', () => {
    expect(costOf(usage({ inputTokens: 1 }), { asOf: '2026-12-01', tiers: [] })).toBeUndefined();
  });

  it('zero usage costs nothing', () => {
    expect(costOf(usage({}), HAIKU)).toBe(0);
  });
});
