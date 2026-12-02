// Usage meter (plan M2 Design → Main, M2-16; D-41 budget, F9 cost): main turns each worker `usage{step}` into one
// `usage_daily` request (day × preset × model) with its cost, and reads today's counter for `budgetVerdict`.
// - Cost: `shared/cost.ts` `costOf` on the cloud preset's dated price table, rounded to whole micro-USD per step (the
//   column is an integer; ≤ 0.5 µUSD error a step). A local model costs 0; an OpenAI-compatible endpoint has no known
//   price, so 0 is stored and the settings meter shows the preset's «check your provider's prices» hint (M2-23).
// - Budget counter: `inputTokens` (total, cached included) + `outputTokens` (reasoning included), summed over every
//   provider of the local day (`core/ai/turn.ts` `DailyUsage`). The day is `budgetVerdict`'s `verdict.day`, never
//   recomputed here.
// The chat controller (M2-18) calls `record` for every `usage` message of the running turn, together with the tool
// host's `stepFinished(id, step)`.
import type { DailyUsage } from '../../core/ai/turn.ts';
import { PROVIDER_PRESETS, type PresetId } from '../../content/providers.ts';
import { costOf, type TokenUsage } from '../../shared/cost.ts';
import type { Db } from '../storage/db.ts';

/** One worker step to count: its tokens, under the turn's local day, preset and model. */
export interface MeteredStep {
  readonly day: number;
  readonly preset: PresetId;
  readonly modelId: string;
  readonly usage: TokenUsage;
}

export interface UsageMeter {
  /** Stores the step; `stored` false when the DB wrote nothing (read-only, unavailable, a failed write). */
  record(step: MeteredStep): { readonly stored: boolean; readonly costMicroUsd: number };
  /** Today's counter over every provider, or null before any call that day. */
  dailyUsage(day: number): DailyUsage | null;
}

/** Whole micro-USD of one step: the cloud preset's price table, else 0 (local, or no known price). */
export function stepCostMicroUsd(preset: PresetId, usage: TokenUsage): number {
  const config = PROVIDER_PRESETS[preset];
  if (config.kind !== 'cloud') return 0;
  const cost = costOf(usage, config.prices);
  return cost === undefined ? 0 : Math.round(cost);
}

export function createUsageMeter(db: Pick<Db, 'addUsage' | 'loadUsage'>): UsageMeter {
  return {
    record({ day, preset, modelId, usage }) {
      const costMicroUsd = stepCostMicroUsd(preset, usage);
      const stored = db.addUsage({ day, provider: preset, model: modelId, usage, costMicroUsd });
      return { stored, costMicroUsd };
    },
    dailyUsage(day) {
      const rows = db.loadUsage(day, day);
      if (rows.length === 0) return null;
      return { day, tokens: rows.reduce((total, row) => total + row.input + row.output, 0) };
    },
  };
}
