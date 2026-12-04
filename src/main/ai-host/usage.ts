// Usage meter (plan M2 Design → Main, M2-16; D-41 budget, F9 cost): main turns each worker `usage{step}` into one
// `usage_daily` request (day × preset × model) with its cost, and reads today's counter for `budgetVerdict`.
// - Cost: `shared/cost.ts` `costOf` on the cloud preset's dated price table, rounded to whole micro-USD per step (the
//   column is an integer; ≤ 0.5 µUSD error a step); a non-finite or negative cost is 0. A local model costs 0; an
//   OpenAI-compatible endpoint has no known price, so 0 is stored and the settings meter shows the preset's «check
//   your provider's prices» hint (M2-23).
// - Budget counter: `inputTokens` (total, cached included) + `outputTokens` (reasoning included), summed over every
//   provider of the local day (`core/ai/turn.ts` `DailyUsage`). The day is the one the controller captured at turn
//   start (the same `verdict.day` it passed to `budgetVerdict`), never recomputed here.
// - Fails closed (M2-16 review): the meter also keeps what it recorded in this session per day, in memory, and
//   `dailyUsage` returns the larger of the DB's and memory's totals — a failed write still counts. A DB that cannot be
//   read never reads as «nothing used»: with nothing in memory either, `dailyUsage` returns `'unavailable'`, which the
//   chat turns (M2-18) treat as blocked for every non-loopback destination (the `budget` line; a custom endpoint may
//   be paid too); a loopback model costs nothing and may run.
//   `record` never throws.
// - A step that started but emitted no `usage` (abort, timeout, an error mid-stream) is charged its estimated input
//   (`chargeUnfinished`): the chat turns call it once per step the worker announced (`step-start{step}` /
//   `tool-call{step}`) without its `usage`, with core `turnEstimate().stepInput` (step 0: prefix + history + new text;
//   later steps: plus the tool-result allowance) — the input that step sent, not a share of the reservation (M2-18).
// The chat turns (M2-18) call `record` for every `usage` message of the running turn, together with the tool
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

/** A started step that never reported its usage: charged as `estimateTokens` of input. */
export interface UnfinishedStep {
  readonly day: number;
  readonly preset: PresetId;
  readonly modelId: string;
  /** The step's estimated input tokens (the prompt it was sent). */
  readonly estimateTokens: number;
}

export interface Recorded {
  /** False when the DB wrote nothing (read-only, unavailable, a failed or refused write); memory counted it anyway. */
  readonly stored: boolean;
  readonly costMicroUsd: number;
}

export interface UsageMeter {
  /** Counts the step (DB + memory). Never throws. */
  record(step: MeteredStep): Recorded;
  /** Counts a started step without usage as its estimated input, priced (DB + memory). Never throws. */
  chargeUnfinished(step: UnfinishedStep): Recorded;
  /**
   * Today's counter over every provider: max(DB, this session's memory); null before any call that day;
   * `'unavailable'` when the DB cannot be read and memory has nothing for the day (blocked for cloud presets).
   */
  dailyUsage(day: number): DailyUsage | null | 'unavailable';
}

/** A token count as a non-negative finite number (anything else counts 0). */
const tokens = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** Whole micro-USD of one step: the cloud preset's price table, else 0 (local, or no known price; a bad cost too). */
export function stepCostMicroUsd(preset: PresetId, usage: TokenUsage): number {
  const config = PROVIDER_PRESETS[preset];
  if (config.kind !== 'cloud') return 0;
  const cost = costOf(usage, config.prices);
  return cost !== undefined && Number.isFinite(cost) && cost > 0 ? Math.round(cost) : 0;
}

export function createUsageMeter(db: Pick<Db, 'addUsage' | 'loadUsage'>): UsageMeter {
  /** Tokens this session counted, by local day. */
  const counted = new Map<number, number>();

  const count = ({ day, preset, modelId, usage }: MeteredStep): Recorded => {
    const costMicroUsd = stepCostMicroUsd(preset, usage);
    counted.set(day, (counted.get(day) ?? 0) + tokens(usage.inputTokens) + tokens(usage.outputTokens));
    let stored: boolean;
    try {
      stored = db.addUsage({ day, provider: preset, model: modelId, usage, costMicroUsd });
    } catch {
      // A usage outside the DB schema or a closed DB: the memory total still holds it.
      stored = false;
    }
    return { stored, costMicroUsd };
  };

  return {
    record: count,
    chargeUnfinished({ day, preset, modelId, estimateTokens }) {
      return count({
        day,
        preset,
        modelId,
        usage: {
          inputTokens: Math.ceil(tokens(estimateTokens)),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      });
    },
    dailyUsage(day) {
      const memory = counted.get(day) ?? 0;
      let rows: ReturnType<typeof db.loadUsage>;
      try {
        rows = db.loadUsage(day, day);
      } catch {
        rows = undefined;
      }
      if (rows === undefined) return memory > 0 ? { day, tokens: memory } : 'unavailable';
      if (rows.length === 0 && memory === 0) return null;
      const stored = rows.reduce((total, row) => total + row.input + row.output, 0);
      return { day, tokens: Math.max(stored, memory) };
    },
  };
}
