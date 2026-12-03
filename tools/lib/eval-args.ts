// `pnpm eval` command line (plan M2-25). Strict: an unknown flag or a bad value is a usage error (exit 2). The mock
// provider is the default and needs nothing; a live provider runs only with `--live` (owner-approved runs, M2-27):
// `haiku` reads its key from the environment variable `EVAL_KEY_ENV` (documented in `.env.example`; this tool never
// reads a `.env` file), `ollama` needs `--model` and talks to a loopback endpoint only. A live run stops after the case
// that takes its total cost past `--max-cost` (default `EVAL_MAX_COST_USD`).
import { BUILTIN_CHARACTERS } from '../../src/content/characters/index.ts';
import { PROVIDER_PRESETS } from '../../src/content/providers.ts';
import { apiKeySchema, baseUrlSchema, isLoopbackDestination } from '../../src/shared/ai-worker.ts';
import { BUILTIN_PREFIX, toBuiltinId } from '../../src/shared/pack.ts';
import { parseCli, UsageError, wantsHelp } from './cli.ts';
import type { EvalProvider } from './eval-run.ts';

/** The environment variable a live Haiku run takes its API key from. */
export const EVAL_KEY_ENV = 'PIXMATES_EVAL_ANTHROPIC_KEY';

export const EVAL_PROVIDERS = ['mock', 'haiku', 'ollama'] as const;

/**
 * The default spend cap of a live run, USD: D-41 approved ≈ $0.02–0.05 for the M2-27 Haiku run. The run stops after
 * the case that takes the total past it (a case is never cut mid-way).
 */
export const EVAL_MAX_COST_USD = 0.05;
/** The highest `--max-cost` accepted, USD (a typo guard). */
const MAX_COST_CEILING_USD = 5;

export const EVAL_USAGE =
  'Usage: pnpm eval [-- --provider=mock|haiku|ollama] [--case=<glob>] [--character=<id>] [--live] [--model=<id>] [--base-url=<url>] [--structured=native|tag] [--no-cache] [--max-cost=<usd>]\n\n' +
  '  --provider=<p>     mock (default: scripted, offline), haiku or ollama (live: needs --live)\n' +
  '  --case=<glob>      only cases whose id matches (* and ?), e.g. "slow-*"\n' +
  '  --character=<id>   only cases of this built-in (maid or pixmates.maid)\n' +
  `  --live             allow a live provider (costs money / needs a local model; owner approval). haiku: key in $${EVAL_KEY_ENV}\n` +
  '  --model=<id>       the Ollama model (ollama only)\n' +
  `  --base-url=<url>   the Ollama endpoint, loopback only (default ${PROVIDER_PRESETS.ollama.defaultBaseUrl})\n` +
  "  --structured=<m>   force the Ollama reply format (ollama only; default: content's nativeModels)\n" +
  '  --no-cache         Haiku without prompt caching (haiku only; M2-27 cost comparison)\n' +
  `  --max-cost=<usd>   live runs: stop after the case that takes the total past this (default ${String(EVAL_MAX_COST_USD)})\n\n` +
  'Reports: reports/evals/<date>-<provider>[-<filter>].md + .json; a run with the same name on the same day overwrites them.\n';

export interface EvalArgs {
  readonly help: boolean;
  readonly provider: EvalProvider;
  /** The report's provider name: `mock`, `haiku`, `ollama-<model>`. */
  readonly name: string;
  readonly caseGlob?: RegExp;
  readonly character?: string;
  /** The report-name suffix of a filtered run (`--case`, `--character`), e.g. `case-slow-x-maid`. */
  readonly filterSlug?: string;
  /** Live runs: stop after the case that takes the total cost past this. */
  readonly maxCostMicroUsd: number;
}

/** Longest piece of an argv value echoed into an error. */
const ECHO_MAX = 64;
const shown = (value: string): string => JSON.stringify(value.slice(0, ECHO_MAX));

/** A case-id glob (`*`, `?`) as an anchored regex; anything else in it is literal. */
export function globToRegex(glob: string): RegExp {
  if (!/^[a-z0-9*?-]{1,64}$/.test(glob)) throw new UsageError(`--case=${shown(glob)}: only a-z 0-9 - * ?`);
  return new RegExp(`^${glob.replace(/-/g, '\\-').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

/** Parses `pnpm eval` arguments; `env` is consulted only for a live Haiku run. */
export function parseEvalArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): EvalArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const { values } = parseCli(
    {
      usage: EVAL_USAGE,
      options: {
        provider: { type: 'string' },
        case: { type: 'string' },
        character: { type: 'string' },
        model: { type: 'string' },
        'base-url': { type: 'string' },
        live: { type: 'boolean' },
        structured: { type: 'string' },
        'no-cache': { type: 'boolean' },
        'max-cost': { type: 'string' },
      },
    },
    args,
  );
  const help = wantsHelp({ values });
  const kind = values.provider ?? 'mock';
  if (!EVAL_PROVIDERS.some((p) => p === kind))
    throw new UsageError(`--provider=${shown(kind)}: one of ${EVAL_PROVIDERS.join(', ')}`);
  if (kind !== 'ollama' && (values.model !== undefined || values['base-url'] !== undefined)) {
    throw new UsageError('--model and --base-url are for --provider=ollama only');
  }
  if (kind !== 'ollama' && values.structured !== undefined)
    throw new UsageError('--structured is for --provider=ollama only');
  const structured = values.structured;
  if (structured !== undefined && structured !== 'native' && structured !== 'tag')
    throw new UsageError(`--structured=${shown(structured)}: native or tag`);
  if (kind !== 'haiku' && values['no-cache'] === true) throw new UsageError('--no-cache is for --provider=haiku only');
  if (kind === 'mock' && values['max-cost'] !== undefined) throw new UsageError('--max-cost is for a live provider');
  const maxCostUsd = values['max-cost'] === undefined ? EVAL_MAX_COST_USD : Number(values['max-cost']);
  if (!/^\d+(?:\.\d+)?$/.test(values['max-cost'] ?? '0') || !(maxCostUsd > 0) || maxCostUsd > MAX_COST_CEILING_USD)
    throw new UsageError(
      `--max-cost=${shown(values['max-cost'] ?? '')}: USD, > 0 and ≤ ${String(MAX_COST_CEILING_USD)}`,
    );
  if (kind === 'mock' && values.live === true) throw new UsageError('--live is for a live provider');
  if (kind !== 'mock' && values.live !== true && !help) {
    throw new UsageError(`--provider=${kind} calls a live model: add --live (owner-approved runs only)`);
  }
  const caseGlob = values.case === undefined ? undefined : globToRegex(values.case);
  const pack = values.character === undefined ? undefined : toBuiltinId(values.character);
  const character = BUILTIN_CHARACTERS.find((c) => c === pack);
  if (values.character !== undefined && character === undefined) {
    throw new UsageError(`--character=${shown(values.character)} is not a built-in id`);
  }
  const slug = [
    ...(values.case === undefined ? [] : [`case-${values.case.replace(/\*/g, 'x').replace(/\?/g, 'q')}`]),
    ...(character === undefined ? [] : [shortCharacter(character)]),
  ].join('-');
  const rest = {
    help,
    maxCostMicroUsd: Math.round(maxCostUsd * 1_000_000),
    ...(caseGlob === undefined ? {} : { caseGlob }),
    ...(character === undefined ? {} : { character }),
    ...(slug === '' ? {} : { filterSlug: slug }),
  };
  if (help || kind === 'mock') return { ...rest, provider: { kind: 'mock' }, name: 'mock' };
  if (kind === 'haiku') {
    const key = apiKeySchema.safeParse(env[EVAL_KEY_ENV]?.trim());
    if (!key.success) throw new UsageError(`--provider=haiku needs an API key in $${EVAL_KEY_ENV}`);
    return values['no-cache'] === true
      ? { ...rest, provider: { kind: 'haiku', key: key.data, cache: false }, name: 'haiku-nocache' }
      : { ...rest, provider: { kind: 'haiku', key: key.data }, name: 'haiku' };
  }
  const model = values.model;
  if (model === undefined || !/^[\w.:/-]{1,128}$/.test(model))
    throw new UsageError('--provider=ollama needs --model=<id>');
  const baseUrl = values['base-url'] ?? PROVIDER_PRESETS.ollama.defaultBaseUrl;
  if (!baseUrlSchema.safeParse(baseUrl).success || !isLoopbackDestination(baseUrl)) {
    throw new UsageError(`--base-url=${shown(baseUrl)}: a loopback http(s) URL`);
  }
  return {
    ...rest,
    provider: { kind: 'ollama', model, baseUrl, ...(structured === undefined ? {} : { structured }) },
    name: `ollama-${model.replace(/[^\w.-]/g, '_')}${structured === undefined ? '' : `-${structured}`}`,
  };
}

/** `pixmates.maid` → `maid` (report column). */
export const shortCharacter = (id: string): string =>
  id.startsWith(BUILTIN_PREFIX) ? id.slice(BUILTIN_PREFIX.length) : id;
