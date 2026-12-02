// M2-16: the usage meter (main side). Each worker `usage{step}` becomes one `usage_daily` request with its cost
// (`shared/cost.ts` `costOf` on the preset's price table, whole micro-USD); the budget reads today's sum over every
// provider (`inputTokens` total + `outputTokens` total, D-41 counting rule).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_PRESETS } from '../../../src/content/providers.ts';
import { createUsageMeter, stepCostMicroUsd } from '../../../src/main/ai-host/usage.ts';
import { openDb, type Db, type UsageRow, type UsageStep } from '../../../src/main/storage/db.ts';
import { costOf, type TokenUsage } from '../../../src/shared/cost.ts';

const USAGE: TokenUsage = {
  inputTokens: 4_000,
  cacheReadTokens: 2_000,
  cacheWriteTokens: 1_000,
  outputTokens: 300,
  reasoningTokens: 100,
};

const ZERO: TokenUsage = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-usage-'));
  db = openDb({ dir, log: () => undefined, now: 0 });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('stepCostMicroUsd', () => {
  it('a cloud preset is priced by its own table, rounded to whole micro-USD', () => {
    const exact = costOf(USAGE, PROVIDER_PRESETS.haiku.prices);
    expect(exact).toBeDefined();
    expect(stepCostMicroUsd('haiku', USAGE)).toBe(Math.round(exact ?? -1));
    expect(stepCostMicroUsd('opus', USAGE)).toBe(Math.round(costOf(USAGE, PROVIDER_PRESETS.opus.prices) ?? -1));
    expect(stepCostMicroUsd('opus', USAGE)).toBeGreaterThan(stepCostMicroUsd('haiku', USAGE));
  });

  it('a local model costs nothing; a custom endpoint has no known price (0, the UI shows its hint)', () => {
    expect(stepCostMicroUsd('ollama', USAGE)).toBe(0);
    expect(stepCostMicroUsd('openai-compatible', USAGE)).toBe(0);
  });

  it('a fractional cost rounds to the nearest whole micro-USD (Haiku tier 1: 0.1 µUSD per input token)', () => {
    const input = (inputTokens: number): TokenUsage => ({ ...ZERO, inputTokens });
    expect(stepCostMicroUsd('haiku', input(1_003))).toBe(100);
    expect(stepCostMicroUsd('haiku', input(1_007))).toBe(101);
  });

  it('a non-finite or negative cost is 0', () => {
    expect(stepCostMicroUsd('haiku', { ...ZERO, inputTokens: Number.POSITIVE_INFINITY })).toBe(0);
    expect(stepCostMicroUsd('haiku', { ...ZERO, outputTokens: -1_000 })).toBe(0);
    expect(stepCostMicroUsd('haiku', { ...ZERO, inputTokens: Number.NaN })).toBe(0);
  });
});

/** A DB double whose reads and writes can be broken. */
function fakeDb(state: { reads: 'ok' | 'unreadable' | 'throws'; writes: 'ok' | 'fail' | 'throws' }) {
  const rows: UsageRow[] = [];
  return {
    rows,
    db: {
      addUsage: vi.fn((step: UsageStep) => {
        if (state.writes === 'throws') throw new TypeError('[db] a usage step outside the schema');
        if (state.writes === 'fail') return false;
        rows.push({
          day: step.day,
          provider: step.provider,
          model: step.model,
          requests: 1,
          input: step.usage.inputTokens,
          cacheRead: step.usage.cacheReadTokens,
          cacheWrite: step.usage.cacheWriteTokens,
          output: step.usage.outputTokens,
          costMicroUsd: step.costMicroUsd,
        });
        return true;
      }),
      loadUsage: vi.fn((from: number, to: number) => {
        if (state.reads === 'throws') throw new Error('[db] loadUsage after close');
        if (state.reads === 'unreadable') return undefined;
        return rows.filter((r) => r.day >= from && r.day <= to);
      }),
    } satisfies Pick<Db, 'addUsage' | 'loadUsage'>,
  };
}

describe('createUsageMeter: failures never read as «nothing used» (budget fails closed)', () => {
  const step = (usage: TokenUsage = USAGE) =>
    ({ day: 20_500, preset: 'haiku', modelId: 'claude-haiku-5-5', usage }) as const;

  it('a write that fails or throws: record never throws, and the day still counts it from memory', () => {
    for (const writes of ['fail', 'throws'] as const) {
      const { db } = fakeDb({ reads: 'ok', writes });
      const meter = createUsageMeter(db);
      expect(meter.record(step())).toEqual({ stored: false, costMicroUsd: stepCostMicroUsd('haiku', USAGE) });
      expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 4_300 });
    }
  });

  it('a bad cost is stored as 0 and the finite tokens still count', () => {
    const { db, rows } = fakeDb({ reads: 'ok', writes: 'ok' });
    const meter = createUsageMeter(db);
    expect(meter.record(step({ ...ZERO, inputTokens: 500, outputTokens: -1_000 }))).toEqual({
      stored: true,
      costMicroUsd: 0,
    });
    expect(rows[0]?.costMicroUsd).toBe(0);
    expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 500 });
  });

  it('an unreadable DB: memory when this session counted anything, else `unavailable` (never null)', () => {
    for (const reads of ['unreadable', 'throws'] as const) {
      const { db } = fakeDb({ reads, writes: 'fail' });
      const meter = createUsageMeter(db);
      expect(meter.dailyUsage(20_500)).toBe('unavailable');
      meter.record(step());
      expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 4_300 });
      expect(meter.dailyUsage(20_501)).toBe('unavailable');
    }
  });

  it('the larger of the DB and memory counts', () => {
    const { db, rows } = fakeDb({ reads: 'ok', writes: 'ok' });
    rows.push({
      day: 20_500,
      provider: 'opus',
      model: 'claude-opus-5-5',
      requests: 3,
      input: 9_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1_000,
      costMicroUsd: 1,
    });
    const meter = createUsageMeter(db);
    meter.record(step());
    expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 10_000 + 4_300 });
    rows.length = 0;
    expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 4_300 });
  });

  it('chargeUnfinished counts a started step without usage as its estimated input, priced', () => {
    const { db, rows } = fakeDb({ reads: 'ok', writes: 'ok' });
    const meter = createUsageMeter(db);
    expect(
      meter.chargeUnfinished({ day: 20_500, preset: 'haiku', modelId: 'claude-haiku-5-5', estimateTokens: 3_000 }),
    ).toEqual({
      stored: true,
      costMicroUsd: 300,
    });
    expect(rows).toMatchObject([{ provider: 'haiku', requests: 1, input: 3_000, output: 0, costMicroUsd: 300 }]);
    expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 3_000 });
  });
});

describe('createUsageMeter', () => {
  it('records each step as one request with its cost under its day, preset and model', () => {
    const meter = createUsageMeter(db);
    expect(meter.record({ day: 20_500, preset: 'haiku', modelId: 'claude-haiku-5-5', usage: USAGE })).toEqual({
      stored: true,
      costMicroUsd: stepCostMicroUsd('haiku', USAGE),
    });
    meter.record({ day: 20_500, preset: 'haiku', modelId: 'claude-haiku-5-5', usage: USAGE });
    expect(db.loadUsage(20_500, 20_500)).toEqual([
      {
        day: 20_500,
        provider: 'haiku',
        model: 'claude-haiku-5-5',
        requests: 2,
        input: 8_000,
        cacheRead: 4_000,
        cacheWrite: 2_000,
        output: 600,
        costMicroUsd: 2 * stepCostMicroUsd('haiku', USAGE),
      },
    ]);
  });

  it("today's counter sums every provider of that day only: input total + output total", () => {
    const meter = createUsageMeter(db);
    expect(meter.dailyUsage(20_500)).toBeNull();
    meter.record({ day: 20_500, preset: 'haiku', modelId: 'claude-haiku-5-5', usage: USAGE });
    meter.record({ day: 20_500, preset: 'ollama', modelId: 'qwen3:8b', usage: USAGE });
    meter.record({ day: 20_499, preset: 'haiku', modelId: 'claude-haiku-5-5', usage: USAGE });
    expect(meter.dailyUsage(20_500)).toEqual({ day: 20_500, tokens: 2 * (4_000 + 300) });
    expect(meter.dailyUsage(20_501)).toBeNull();
  });
});
