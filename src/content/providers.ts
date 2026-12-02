// Provider presets (SPEC §6.3, D-25, D-36). Data only: model ids, dated prices and provider options are read when a
// model instance is built (M2-14, instances only: a string id would route through the Vercel gateway, ADR 003
// addendum). Prices are USD per 1M tokens, verified against platform.claude.com on 2026-12-01 (plan M2-00 result);
// re-check before a release and bump `asOf`. Nothing is pre-selected (`DEFAULT_PRESET` null); «recommended» marks
// Haiku (cloud) and Ollama (free / private).
import { DAILY_TOKEN_BUDGET } from './ai.ts';

export const PRESET_IDS = ['ollama', 'haiku', 'opus', 'openai-compatible'] as const;
export type PresetId = (typeof PRESET_IDS)[number];

/** No preset is chosen until the user picks one (D-36). */
export const DEFAULT_PRESET: PresetId | null = null;

/**
 * One price tier. A request is priced on its own prompt length (cache reads and writes included): the first tier whose
 * `upToPromptTokens` is ≥ the prompt applies; the last tier has `null` (no upper bound). `cacheWrite` is the 5-minute write.
 */
export interface PriceTier {
  readonly upToPromptTokens: number | null;
  readonly in: number;
  readonly out: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface PriceTable {
  /** ISO date the prices were verified. */
  readonly asOf: string;
  /** Ascending by `upToPromptTokens`. */
  readonly tiers: readonly PriceTier[];
}

/** Provider options (read by the worker's provider builder); Anthropic reasoning effort and prompt caching. */
export interface AnthropicOptions {
  /** `output_config.effort`; adaptive thinking stays on (F9: thinking `disabled` + structured output may skip a tool call). */
  readonly effort: 'low' | 'medium' | 'high';
  /** `cacheControl: ephemeral` on the stable prefix (system + persona + tool declarations). */
  readonly cache: boolean;
}

interface PresetCommon {
  /** Shown as the «recommended» tag. */
  readonly recommended: boolean;
  /** Under the advanced section of the picker. */
  readonly advanced: boolean;
  /** `native` = structured output via the SDK; `tag` = the `[emotion]` prefix fallback (SPEC §6.2). */
  readonly structured: 'native' | 'tag';
}

/** A preset with no provider options. */
type NoOptions = Readonly<Record<string, never>>;

export interface CloudPreset extends PresetCommon {
  readonly kind: 'cloud';
  readonly modelId: string;
  /**
   * Where the SDK's own endpoint sends data: an origin exactly as `destinationOf` gives it (M2-10/11 review). Main
   * compares the disclosure ack with it; the worker builds the provider on `<destination>/v1` and its fetch refuses any
   * other origin (`main/ai/providers.ts`).
   */
  readonly destination: string;
  readonly prices: PriceTable;
  readonly options: AnthropicOptions;
  readonly hint: CostHint;
}

export interface LocalPreset extends PresetCommon {
  readonly kind: 'local';
  /** `null`: picked from the models the server lists. */
  readonly modelId: string | null;
  /** The server's own endpoint (loopback); the user may change it. Cloud and custom presets have none. */
  readonly defaultBaseUrl: string;
  /**
   * Models that get the `[emotion]` tag mode instead of `structured` (M2-14 decision: a per-model override, filled from
   * the M2-26 eval). An entry matches the exact model id or its family (the part before `:`), case-insensitively.
   */
  readonly tagModels: readonly string[];
  readonly options: NoOptions;
}

/**
 * An estimate shown on the card until the measured cost per message replaces it (`MEASURED_HINT_MIN_MESSAGES`).
 * - `usd`: `perMessageUsd` is a per-message estimate; `monthlyMaxUsd` is an upper bound at the default daily token
 *   limit (the whole budget billed as output for 30 days), shown as «≤ $X a month at the default limit»;
 * - `relative`: how many times dearer than Haiku (output price), for a preset that is only compared.
 */
export type CostHint =
  | { readonly kind: 'usd'; readonly perMessageUsd: number; readonly monthlyMaxUsd: number }
  | { readonly kind: 'relative'; readonly timesHaiku: number };

/** Worst-case USD a month: every token of `dailyTokens` billed at the output price (USD per 1M tokens) for 30 days. */
export const monthlyCeilingUsd = (dailyTokens: number, outPerMTok: number): number =>
  ((dailyTokens * 30) / 1_000_000) * outPerMTok;

export interface OpenAiCompatiblePreset extends PresetCommon {
  readonly kind: 'custom';
  readonly modelId: null;
  readonly options: NoOptions;
  /** i18n key of the «billed service, check your provider's prices» hint (no price is known). */
  readonly hintKey: 'preset.openaiCompatible.priceHint';
}

export type ProviderPreset = CloudPreset | LocalPreset | OpenAiCompatiblePreset;

/** The tier every normal prompt falls in (history is trimmed far below 100k). */
const HAIKU_TIER_1: PriceTier = { upToPromptTokens: 100_000, in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const HAIKU_PRICES: PriceTable = {
  asOf: '2026-12-01',
  tiers: [HAIKU_TIER_1, { upToPromptTokens: null, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
};

export const PROVIDER_PRESETS = {
  ollama: {
    kind: 'local',
    recommended: true,
    advanced: false,
    // Native structured output (Ollama `format` = the JSON schema); a model that fails it goes to `tagModels` (M2-14:
    // a per-model override, filled from the M2-26 eval). A native reply that still fails to parse is read as tag text
    // (`toSafeReply`), so it degrades to `neutral` instead of failing.
    structured: 'native',
    modelId: null,
    defaultBaseUrl: 'http://127.0.0.1:11434',
    tagModels: [],
    options: {},
  },
  haiku: {
    kind: 'cloud',
    recommended: true,
    advanced: false,
    structured: 'native',
    modelId: 'claude-haiku-5-5',
    destination: 'https://api.anthropic.com',
    prices: HAIKU_PRICES,
    options: { effort: 'low', cache: true },
    // Per message: an estimate (≈ 1.5k cached prefix + history in, a few hundred out). Monthly: derived from the
    // default budget, 500k tokens a day × 30 days at the tier-1 output price = $7.50 (D-44), an upper bound. The live eval
    // (M2-27) replaces both with the measured number.
    hint: {
      kind: 'usd',
      perMessageUsd: 0.0005,
      monthlyMaxUsd: monthlyCeilingUsd(DAILY_TOKEN_BUDGET, HAIKU_TIER_1.out),
    },
  },
  opus: {
    kind: 'cloud',
    recommended: false,
    advanced: false,
    structured: 'native',
    modelId: 'claude-opus-5-5',
    destination: 'https://api.anthropic.com',
    prices: {
      asOf: '2026-12-01',
      tiers: [{ upToPromptTokens: null, in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
    },
    // Thinking cannot be turned off on Opus 5.5; effort `low` keeps the output (and the bill) small.
    options: { effort: 'low', cache: true },
    // Output price ratio, 20 / 0.5 (a test keeps it within 10 % of the price tables).
    hint: { kind: 'relative', timesHaiku: 40 },
  },
  'openai-compatible': {
    kind: 'custom',
    recommended: false,
    advanced: true,
    // A generic endpoint's structured-output support varies, so the validated tag fallback is the safe default.
    structured: 'tag',
    modelId: null,
    options: {},
    hintKey: 'preset.openaiCompatible.priceHint',
  },
} as const satisfies Record<PresetId, ProviderPreset>;
