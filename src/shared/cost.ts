// Cost of a model step (plan M2 Design → Shared, F9; prices in `content/providers.ts`). AI SDK 7 reports
// `inputTokens` as the whole prompt (uncached + cache reads + cache writes) and `outputTokens` as the whole output
// (reasoning included), so each part is priced once at its own rate: the cached part is never added on top of the
// full input, and reasoning is billed as output inside `outputTokens`. Prices are USD per 1M tokens, so one token
// costs exactly `price` micro-USD. Cache writes are priced at the 5-minute rate (`cacheWrite`): the app only uses the
// default 5-minute cache, never 1-hour writes. Every count is clamped to `AI_WORKER_LIMITS.tokensMax`, so a usage
// message built from it always passes the port contract.
import type { PriceTable } from '../content/providers.ts';
import { AI_WORKER_LIMITS } from './limits.ts';

/** Token counts of one step, normalized (integers ≥ 0; cache reads + writes ≤ input; reasoning ≤ output). */
export interface TokenUsage {
  /** The whole prompt, cache reads and writes included. */
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** The whole output, reasoning included. */
  readonly outputTokens: number;
  /** Part of `outputTokens`, for display. */
  readonly reasoningTokens: number;
}

/**
 * The fields of AI SDK 7 `LanguageModelUsage` this module reads (structural, so shared needs no AI SDK import; only
 * the worker bundle may import it, ADR 017 §3).
 */
export interface SdkUsage {
  readonly inputTokens?: number | undefined;
  readonly inputTokenDetails?: {
    readonly noCacheTokens?: number | undefined;
    readonly cacheReadTokens?: number | undefined;
    readonly cacheWriteTokens?: number | undefined;
  };
  readonly outputTokens?: number | undefined;
  readonly outputTokenDetails?: {
    readonly textTokens?: number | undefined;
    readonly reasoningTokens?: number | undefined;
  };
}

const TOKENS_MAX = AI_WORKER_LIMITS.tokensMax;

/** A count within the port bound. */
const clamp = (n: number): number => Math.min(n, TOKENS_MAX);

/**
 * A provider count as a whole token count: missing, negative or non-finite → 0; a fraction rounds up; beyond
 * `tokensMax` → `tokensMax`.
 */
const count = (n: number | undefined): number =>
  n !== undefined && Number.isFinite(n) && n > 0 ? clamp(Math.ceil(n)) : 0;

/** AI SDK usage → `TokenUsage`. A missing total is rebuilt from its details; a detail is clamped to its total. */
export function fromSdkUsage(usage: SdkUsage): TokenUsage {
  const inDetails = usage.inputTokenDetails;
  const outDetails = usage.outputTokenDetails;
  const cacheRead = count(inDetails?.cacheReadTokens);
  const cacheWrite = count(inDetails?.cacheWriteTokens);
  const reasoning = count(outDetails?.reasoningTokens);
  const inputTokens =
    usage.inputTokens === undefined
      ? clamp(count(inDetails?.noCacheTokens) + cacheRead + cacheWrite)
      : count(usage.inputTokens);
  const outputTokens =
    usage.outputTokens === undefined ? clamp(count(outDetails?.textTokens) + reasoning) : count(usage.outputTokens);
  const cacheReadTokens = Math.min(cacheRead, inputTokens);
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens: Math.min(cacheWrite, inputTokens - cacheReadTokens),
    outputTokens,
    reasoningTokens: Math.min(reasoning, outputTokens),
  };
}

/**
 * Micro-USD of one step. The tier is picked by the whole prompt (cache included): the first tier whose bound is ≥ the
 * prompt, else the last tier (a bounded last tier still prices, never free). Undefined for a table with no tier.
 */
export function costOf(usage: TokenUsage, prices: PriceTable): number | undefined {
  const tier =
    prices.tiers.find((t) => t.upToPromptTokens === null || usage.inputTokens <= t.upToPromptTokens) ??
    prices.tiers.at(-1);
  if (tier === undefined) return undefined;
  const uncached = Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens);
  return (
    uncached * tier.in +
    usage.cacheReadTokens * tier.cacheRead +
    usage.cacheWriteTokens * tier.cacheWrite +
    usage.outputTokens * tier.out
  );
}
