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
  /**
   * Top-level automatic caching (`cacheControl: ephemeral` on the request): Anthropic puts the breakpoint at the end of
   * the prompt, so a later request reuses the prefix only if it is byte-identical up to that point and comes within
   * 5 min — the next step of the same turn (same prompt + the step's tool results) and, across turns, only while the
   * history before the new message is unchanged. A prompt shorter than the model's minimum cacheable length is not
   * cached at all (the SDK docs list 4096 tokens for the 4.5 models; the 5.5 minimum is unverified — M2-27 checks
   * `cacheReadTokens`). Layout that keeps the prefix stable (M2-16): tools → system (base rules + persona,
   * byte-stable per conversation, its own message-level breakpoint) → history; memory facts, state summary and data
   * blocks ride in the latest user message. M2-27 compares cost with and without; `false` if writes dominate.
   */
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

/** Ollama's `think` request field: off, on, or a level (for the models that take one). */
export type OllamaThink = boolean | 'low' | 'medium' | 'high';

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
   * The allow-list of models that get native structured output (Ollama `format` = the reply's JSON schema); every other
   * model, a user's own included, gets `structured` (the `[emotion]` tag). M2-14 review decision: a model is added
   * only after it passes the M2-26 tool cases (CPU, CPU + RAM, unavailable reader, disk) in native mode. An entry is
   * lowercase and matches the exact model id or its family (the part before `:`), compared lowercased.
   */
  readonly nativeModels: readonly string[];
  /**
   * Ollama `think` per model (`default` for any model not listed; same matching as `nativeModels`). `false` by default:
   * a thinking model's reasoning eats the step's output cap and, with `format`, may leave the final step empty (that
   * degrades via `toSafeReply`). A per-call `reasoning` never overrides it (the middleware drops it).
   */
  readonly think: { readonly default: OllamaThink; readonly models: Readonly<Record<string, OllamaThink>> };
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
    // The `[emotion]` tag by default (M2-14 review): native structured output only for models in `nativeModels`,
    // each added after it passes the M2-26 native-mode tool cases. Any reply that fails to parse degrades via
    // `toSafeReply` (tag text → `neutral`), never a failure.
    structured: 'tag',
    modelId: null,
    defaultBaseUrl: 'http://127.0.0.1:11434',
    nativeModels: [],
    think: { default: false, models: {} },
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

// --- Per-model rules (tiny pure helpers over the data above; main and the worker both read them, M2-18) ---

/** The lowercased model id and its family (the part before `:`), the two keys a per-model content entry may use. */
export function modelKeys(modelId: string): readonly [id: string, family: string] {
  const id = modelId.toLowerCase();
  return [id, id.split(':')[0] ?? id];
}

/** Structured output or the `[emotion]` tag: Ollama is native only for a model (or family) in `nativeModels`. */
export function structuredMode(
  preset: PresetId,
  modelId: string,
  nativeModels: readonly string[] = PROVIDER_PRESETS.ollama.nativeModels,
): 'native' | 'tag' {
  const config = PROVIDER_PRESETS[preset];
  if (config.kind !== 'local') return config.structured;
  const [id, family] = modelKeys(modelId);
  return nativeModels.some((entry) => entry === id || entry === family) ? 'native' : config.structured;
}
