// Provider presets (SPEC §6.3, D-25, D-36). Data only: model ids, dated prices and provider options are read when a
// model instance is built (M2-14, instances only: a string id would route through the Vercel gateway, ADR 003
// addendum). Prices are USD per 1M tokens, verified against platform.claude.com on 2026-12-01 (plan M2-00 result);
// re-check before a release and bump `asOf`. Nothing is pre-selected (`DEFAULT_PRESET` null); «recommended» marks
// Haiku (cloud) and Ollama (free / private).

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
  /** Fixed endpoint of the preset, or `null` (user-entered, https or loopback only). */
  readonly defaultBaseUrl: string | null;
}

export interface CloudPreset extends PresetCommon {
  readonly kind: 'cloud';
  readonly modelId: string;
  readonly prices: PriceTable;
  readonly options: AnthropicOptions;
  readonly hint: CostHint;
}

export interface LocalPreset extends PresetCommon {
  readonly kind: 'local';
  /** `null`: picked from the models the server lists. */
  readonly modelId: string | null;
  readonly options: Readonly<Record<string, never>>;
}

/** An estimate shown on the card until the measured cost per message replaces it (`MEASURED_HINT_MIN_MESSAGES`). */
export type CostHint =
  | { readonly perMessageUsd: number; readonly monthlyUsd: { readonly min: number; readonly max: number } }
  | { readonly timesHaiku: number };

export interface OpenAiCompatiblePreset extends PresetCommon {
  readonly kind: 'custom';
  readonly modelId: null;
  readonly options: Readonly<Record<string, never>>;
}

export type ProviderPreset = CloudPreset | LocalPreset | OpenAiCompatiblePreset;

export const PROVIDER_PRESETS = {
  ollama: {
    kind: 'local',
    recommended: true,
    advanced: false,
    structured: 'native',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    modelId: null,
    options: {},
  },
  haiku: {
    kind: 'cloud',
    recommended: true,
    advanced: false,
    structured: 'native',
    defaultBaseUrl: null,
    modelId: 'claude-haiku-5-5',
    prices: {
      asOf: '2026-12-01',
      tiers: [
        { upToPromptTokens: 100_000, in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
        { upToPromptTokens: null, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
      ],
    },
    options: { effort: 'low', cache: true },
    // SPEC §6.3 estimate; the live eval (M2-27) replaces it with the measured number.
    hint: { perMessageUsd: 0.0005, monthlyUsd: { min: 1.5, max: 5 } },
  },
  opus: {
    kind: 'cloud',
    recommended: false,
    advanced: false,
    structured: 'native',
    defaultBaseUrl: null,
    modelId: 'claude-opus-5-5',
    prices: {
      asOf: '2026-12-01',
      tiers: [{ upToPromptTokens: null, in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
    },
    // Thinking cannot be turned off on Opus 5.5; effort `low` keeps the output (and the bill) small.
    options: { effort: 'low', cache: true },
    hint: { timesHaiku: 40 },
  },
  'openai-compatible': {
    kind: 'custom',
    recommended: false,
    advanced: true,
    // A generic endpoint's structured-output support varies, so the validated tag fallback is the safe default.
    structured: 'tag',
    defaultBaseUrl: null,
    modelId: null,
    options: {},
  },
} as const satisfies Record<PresetId, ProviderPreset>;
