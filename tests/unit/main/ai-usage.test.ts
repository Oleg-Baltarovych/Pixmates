// M2-16: the usage meter (main side). Each worker `usage{step}` becomes one `usage_daily` request with its cost
// (`shared/cost.ts` `costOf` on the preset's price table, whole micro-USD); the budget reads today's sum over every
// provider (`inputTokens` total + `outputTokens` total, D-41 counting rule).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '../../../src/content/providers.ts';
import { createUsageMeter, stepCostMicroUsd } from '../../../src/main/ai-host/usage.ts';
import { openDb, type Db } from '../../../src/main/storage/db.ts';
import { costOf, type TokenUsage } from '../../../src/shared/cost.ts';

const USAGE: TokenUsage = {
  inputTokens: 4_000,
  cacheReadTokens: 2_000,
  cacheWriteTokens: 1_000,
  outputTokens: 300,
  reasoningTokens: 100,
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
