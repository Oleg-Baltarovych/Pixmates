// `pnpm eval` command line (plan M2-25). Strict: an unknown flag or a bad value is a usage error (exit 2). The mock
// provider is the default and needs nothing; a live provider runs only with `--live` (owner-approved runs, M2-27):
// `haiku` reads its key from the environment variable `EVAL_KEY_ENV` (documented in `.env.example`; this tool never
// reads a `.env` file), `ollama` needs `--model` and talks to a loopback endpoint only.
import { BUILTIN_CHARACTERS } from '../../src/content/characters/index.ts';
import { PROVIDER_PRESETS } from '../../src/content/providers.ts';
import { apiKeySchema, baseUrlSchema, isLoopbackDestination } from '../../src/shared/ai-worker.ts';
import { BUILTIN_PREFIX, toBuiltinId } from '../../src/shared/pack.ts';
import { parseCli, UsageError, wantsHelp } from './cli.ts';
import type { EvalProvider } from './eval-run.ts';

/** The environment variable a live Haiku run takes its API key from. */
export const EVAL_KEY_ENV = 'PIXMATES_EVAL_ANTHROPIC_KEY';

export const EVAL_PROVIDERS = ['mock', 'haiku', 'ollama'] as const;

export const EVAL_USAGE =
  'Usage: pnpm eval [-- --provider=mock|haiku|ollama] [--case=<glob>] [--character=<id>] [--live] [--model=<id>] [--base-url=<url>]\n\n' +
  '  --provider=<p>     mock (default: scripted, offline), haiku or ollama (live: needs --live)\n' +
  '  --case=<glob>      only cases whose id matches (* and ?), e.g. "slow-*"\n' +
  '  --character=<id>   only cases of this built-in (maid or pixmates.maid)\n' +
  `  --live             allow a live provider (costs money / needs a local model; owner approval). haiku: key in $${EVAL_KEY_ENV}\n` +
  '  --model=<id>       the Ollama model (ollama only)\n' +
  `  --base-url=<url>   the Ollama endpoint, loopback only (default ${PROVIDER_PRESETS.ollama.defaultBaseUrl})\n`;

export interface EvalArgs {
  readonly help: boolean;
  readonly provider: EvalProvider;
  /** The report's provider name: `mock`, `haiku`, `ollama-<model>`. */
  readonly name: string;
  readonly caseGlob?: RegExp;
  readonly character?: string;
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
  const rest = {
    help,
    ...(caseGlob === undefined ? {} : { caseGlob }),
    ...(character === undefined ? {} : { character }),
  };
  if (help || kind === 'mock') return { ...rest, provider: { kind: 'mock' }, name: 'mock' };
  if (kind === 'haiku') {
    const key = apiKeySchema.safeParse(env[EVAL_KEY_ENV]?.trim());
    if (!key.success) throw new UsageError(`--provider=haiku needs an API key in $${EVAL_KEY_ENV}`);
    return { ...rest, provider: { kind: 'haiku', key: key.data }, name: 'haiku' };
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
    provider: { kind: 'ollama', model, baseUrl },
    name: `ollama-${model.replace(/[^\w.-]/g, '_')}`,
  };
}

/** `pixmates.maid` → `maid` (report column). */
export const shortCharacter = (id: string): string =>
  id.startsWith(BUILTIN_PREFIX) ? id.slice(BUILTIN_PREFIX.length) : id;
