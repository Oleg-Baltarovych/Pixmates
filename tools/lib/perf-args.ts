// `pnpm perf` command line (MA-31 + review): strict, so an unknown flag, a bad value or the space-separated form is a
// usage error (exit 2) and never measures the default character under another name. `--character=<id>` names a
// built-in (they ship in the unpacked build); its pack id is passed through as the app's own `--character`.
import { BUILTIN_PREFIX, toBuiltinId } from '../../src/shared/pack.ts';
import { parseCli, UsageError, wantsHelp } from './cli.ts';

export const PERF_USAGE =
  'Usage: pnpm perf [-- --character=<id>] [--skip-build] [--compat-mode] [--walk] [--ai-load | --ai-unload] [--warmup=<s>] [--duration=<s>]\n\n' +
  '  --character=<id>  built-in to measure (maid or pixmates.maid); default = the app default character\n' +
  '  --skip-build      reuse release/win-unpacked (rebuild first if it predates your change)\n' +
  '  --compat-mode     launch the app in compat mode (software rendering, ADR 007)\n' +
  "  --walk            keep the character walking across its surface (the app's --perf-walk)\n" +
  "  --ai-load         start the AI worker and build its providers, no network (the app's --perf-ai-load)\n" +
  "  --ai-unload       unload check (the app's --perf-ai-unload): bubble open + the chat's worker loaded, bubble\n" +
  '                    closed after 90 s, then the product timers (window destroy, worker idle unload); samples\n' +
  '                    until the unload, then --duration more; the verdict is on the window after the unload\n' +
  '  --warmup=<s>      seconds before sampling (default 30)\n' +
  '  --duration=<s>    seconds sampled at 1 Hz (default 120)\n' +
  'Values use the = form only.';

export interface PerfArgs {
  readonly help: boolean;
  readonly skipBuild: boolean;
  /** App `--compat-mode`: software rendering. */
  readonly compat: boolean;
  /** App `--perf-walk`: the character keeps crossing its surface. */
  readonly walk: boolean;
  /** App `--perf-ai-load`: the AI utility process is started and its providers built (ADR 017, M2-02). */
  readonly aiLoad: boolean;
  /** App `--perf-ai-unload`: AI loaded through the chat's own worker, then closed and left to unload (M2-28). */
  readonly aiUnload: boolean;
  readonly warmupS: number;
  readonly durationS: number;
  /** Built-in pack id; absent = the app's default character. */
  readonly character?: string;
}

const DEFAULTS = { warmupS: 30, durationS: 120 } as const;
/** Longest seconds value accepted (one hour). */
const MAX_SECONDS = 3600;
/** Longest piece of an argv value echoed into an error. */
const ECHO_MAX = 64;
const VALUE_FLAGS = ['character', 'warmup', 'duration'] as const;
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...VALUE_FLAGS.map((f) => `--${f}`),
  '--skip-build',
  '--compat-mode',
  '--walk',
  '--ai-load',
  '--ai-unload',
  '--help',
  '-h',
]);

const shown = (value: string): string => JSON.stringify(value.slice(0, ECHO_MAX));

function seconds(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= MAX_SECONDS)) {
    throw new UsageError(`--${name}=${shown(raw)}: needs whole seconds 1–${String(MAX_SECONDS)}`);
  }
  return value;
}

/** Parses `pnpm perf` arguments (`process.argv.slice(2)`); throws a UsageError on anything it does not accept. */
export function parsePerfArgs(argv: readonly string[]): PerfArgs {
  // pnpm forwards the `--` of `pnpm perf -- --character=maid` to the script.
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  for (const name of VALUE_FLAGS) {
    if (args.includes(`--${name}`)) throw new UsageError(`use --${name}=<value> (the = form only)`);
  }
  // Checked here rather than by parseArgs, whose messages echo the whole (untrusted) argument.
  const unknown = args.find((a) => !KNOWN_FLAGS.has(a.split('=', 1)[0] ?? ''));
  if (unknown !== undefined) throw new UsageError(`unknown argument ${shown(unknown)}`);
  const { values } = parseCli(
    {
      usage: PERF_USAGE,
      options: {
        character: { type: 'string', multiple: true },
        warmup: { type: 'string', multiple: true },
        duration: { type: 'string', multiple: true },
        'skip-build': { type: 'boolean', multiple: true },
        'compat-mode': { type: 'boolean', multiple: true },
        walk: { type: 'boolean', multiple: true },
        'ai-load': { type: 'boolean', multiple: true },
        'ai-unload': { type: 'boolean', multiple: true },
      },
    },
    args,
  );
  const once = (name: string, list: readonly unknown[] | undefined): void => {
    if (list !== undefined && list.length > 1) throw new UsageError(`--${name} may be given once`);
  };
  once('character', values.character);
  once('warmup', values.warmup);
  once('duration', values.duration);
  once('skip-build', values['skip-build']);
  once('compat-mode', values['compat-mode']);
  once('walk', values.walk);
  once('ai-load', values['ai-load']);
  once('ai-unload', values['ai-unload']);
  const aiLoad = values['ai-load']?.[0] === true;
  const aiUnload = values['ai-unload']?.[0] === true;
  if (aiLoad && aiUnload) throw new UsageError('use either --ai-load or --ai-unload');
  const [rawCharacter] = values.character ?? [];
  const character = rawCharacter === undefined ? undefined : toBuiltinId(rawCharacter);
  if (rawCharacter !== undefined && character === undefined) {
    throw new UsageError(`--character=${shown(rawCharacter)} is not a built-in id`);
  }
  return {
    help: wantsHelp({ values }),
    skipBuild: values['skip-build']?.[0] === true,
    compat: values['compat-mode']?.[0] === true,
    walk: values.walk?.[0] === true,
    aiLoad,
    aiUnload,
    warmupS: seconds('warmup', values.warmup?.[0], DEFAULTS.warmupS),
    durationS: seconds('duration', values.duration?.[0], DEFAULTS.durationS),
    ...(character === undefined ? {} : { character }),
  };
}

/** The measured mode; `aiLoad` / `aiUnload` absent = off. */
export interface PerfMode {
  readonly compat: boolean;
  readonly walk: boolean;
  readonly aiLoad?: boolean;
  readonly aiUnload?: boolean;
}

/**
 * SPEC §1 budgets (ADR 007): CPU avg of all processes, and the private-bytes sum avg — idle 280 MB, AI loaded (the chat
 * bubble open with its worker, D-41) 350 MB (D-46).
 */
export const PERF_BUDGET = { cpuPercent: 2, idleMemoryMb: 280, aiLoadedMemoryMb: 350 } as const;

/** The memory budget of a mode: AI loaded has its own; the unload check measures idle again (after the unload). */
export const memoryBudgetMb = (mode: PerfMode): number =>
  mode.aiLoad === true ? PERF_BUDGET.aiLoadedMemoryMb : PERF_BUDGET.idleMemoryMb;

export type PerfVerdict = 'within budget' | 'OVER BUDGET';

/** CPU avg strictly under the budget and the private-bytes sum avg at most the mode's memory budget. */
export function perfVerdict(
  measured: { readonly cpuAvg: number; readonly privAvgMb: number },
  mode: PerfMode,
): PerfVerdict {
  return measured.cpuAvg < PERF_BUDGET.cpuPercent && measured.privAvgMb <= memoryBudgetMb(mode)
    ? 'within budget'
    : 'OVER BUDGET';
}

/**
 * Report file name: one per date, character and mode (`2026-11-27-maid.md`, `2026-11-30-maid-compat-walk.md`, `-ai`), so
 * same-day runs of other characters or modes do not overwrite each other.
 */
export function perfReportName(date: string, character: string | undefined, mode?: PerfMode): string {
  const name = character === undefined ? 'default' : character.slice(BUILTIN_PREFIX.length);
  const suffix = [
    mode?.compat === true ? '-compat' : '',
    mode?.walk === true ? '-walk' : '',
    mode?.aiLoad === true ? '-ai' : '',
    mode?.aiUnload === true ? '-unload' : '',
  ].join('');
  return `${date}-${name}${suffix}.md`;
}

/** The app's own switches for a mode (fixed strings, nothing interpolated). */
export function perfAppFlags({ compat, walk, aiLoad = false, aiUnload = false }: PerfMode): string[] {
  return [
    ...(compat ? ['--compat-mode'] : []),
    ...(walk ? ['--perf-walk'] : []),
    ...(aiLoad ? ['--perf-ai-load'] : []),
    ...(aiUnload ? ['--perf-ai-unload'] : []),
  ];
}

/** After the build: the measured pack must be one the unpacked app ships (`shipped` = its characters folders). */
export function checkShipped(id: string, shipped: readonly string[]): void {
  if (!shipped.includes(id)) {
    throw new UsageError(`--character=${id}: the unpacked build ships no such pack (has: ${shipped.join(', ')})`);
  }
}

const COLD_START = /^\[ai\] perf-ai-load #\d+\/\d+: .*, cold start (\d+) ms$/;
const BUBBLE_SHOW = /^\[ai\] perf-ai-load: bubble first show (\d+) ms/;

/** Median of whole numbers (the mean of the middle two for an even count); undefined for none. */
export function median(values: readonly number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid];
  if (hi === undefined) return undefined;
  const lo = sorted.length % 2 === 0 ? sorted[mid - 1] : hi;
  return ((lo ?? hi) + hi) / 2;
}

/**
 * The `--perf-ai-load` cold starts from the app's `[ai]` lines (M2-20): fork → providers built, each sample in order,
 * their median, and the bubble's open → first show. Undefined when the app logged no cold start.
 */
export function coldStartSummary(lines: readonly string[]): string | undefined {
  const samples = lines.flatMap((line) => {
    const ms = COLD_START.exec(line)?.[1];
    return ms === undefined ? [] : [Number(ms)];
  });
  const mid = median(samples);
  if (mid === undefined) return undefined;
  const bubble = lines.map((line) => BUBBLE_SHOW.exec(line)?.[1]).find((ms) => ms !== undefined);
  return (
    `AI worker cold start (fork → providers built): median **${mid.toFixed(0)} ms** over ${String(samples.length)} ` +
    `(${samples.map(String).join(', ')} ms; the first is the coldest)` +
    (bubble === undefined ? '' : `; chat bubble open → first show ${bubble} ms`)
  );
}

/** A step of the `--perf-ai-unload` timeline (M2-28), in order. */
export type UnloadMark = 'closed' | 'window-gone' | 'unloaded';

const UNLOAD_MARKS: ReadonlyMap<string, UnloadMark> = new Map([
  ['[ai] perf-ai-unload: bubble closed', 'closed'],
  ['[ai] perf-ai-unload: chat window destroyed', 'window-gone'],
  ['[ai] perf-ai-unload: worker unloaded', 'unloaded'],
]);

/** The unload step an app log line marks (`main/ai-host/perf-unload.ts` logs them), or undefined. */
export const unloadMark = (line: string): UnloadMark | undefined => UNLOAD_MARKS.get(line);
