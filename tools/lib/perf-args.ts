// `pnpm perf` command line (MA-31 + review): strict, so an unknown flag, a bad value or the space-separated form is a
// usage error (exit 2) and never measures the default character under another name. `--character=<id>` names a
// built-in (they ship in the unpacked build); its pack id is passed through as the app's own `--character`.
import { AI_UNLOAD_IDLE_MS, CHAT_KEEP_HIDDEN_MS } from '../../src/content/ai.ts';
import { PERF_AI_UNLOAD_LOG, PERF_AI_UNLOAD_SHOW_MS } from '../../src/main/ai-host/perf-unload.ts';
import { PERF_CHAT_LOG } from '../../src/main/chat/perf-open.ts';
import { PERF_DEV_HOOK_BURST_MS, PERF_DEV_MCP_CALL_MS } from '../../src/content/dev.ts';
import { PERF_DEV_LOG } from '../../src/main/companion/perf-switch.ts';
import { BUILTIN_PREFIX, toBuiltinId } from '../../src/shared/pack.ts';
import { parseCli, UsageError, wantsHelp } from './cli.ts';

const DEFAULTS = { warmupS: 30, durationS: 120 } as const;
/** `--dev`: after the first MCP call, seconds before the window is measured. */
export const DEV_SETTLE_S = 10;
/** `--ai-unload`: after the worker's unload, seconds before the idle window is measured. */
export const UNLOAD_SETTLE_S = 10;
/** `--ai-unload` at the default duration: show + window destroy + idle unload + settle + measure, whole minutes. */
const UNLOAD_TOTAL_MIN = Math.round(
  (PERF_AI_UNLOAD_SHOW_MS + CHAT_KEEP_HIDDEN_MS + AI_UNLOAD_IDLE_MS) / 60_000 +
    (UNLOAD_SETTLE_S + DEFAULTS.durationS) / 60,
);

export const PERF_USAGE =
  'Usage: pnpm perf [-- --character=<id>] [--skip-build] [--compat-mode] [--walk] [--ai-load | --ai-unload | --dev [--ci-repo=<path>]] [--warmup=<s>] [--duration=<s>]\n\n' +
  '  --character=<id>  built-in to measure (maid or pixmates.maid); default = the app default character\n' +
  '  --skip-build      reuse release/win-unpacked (rebuild first if it predates your change)\n' +
  '  --compat-mode     launch the app in compat mode (software rendering, ADR 007)\n' +
  "  --walk            keep the character walking across its surface (the app's --perf-walk)\n" +
  "  --ai-load         start the AI worker and build its providers, no network (the app's --perf-ai-load)\n" +
  "  --ai-unload       unload check (the app's --perf-ai-unload): bubble open + the chat's worker loaded, bubble\n" +
  `                    closed after ${String(PERF_AI_UNLOAD_SHOW_MS / 1000)} s, then the product timers (window destroy, worker idle unload);\n` +
  '                    samples until the unload, then --duration more; the verdict is on the window after the\n' +
  `                    unload (≈ ${String(UNLOAD_TOTAL_MIN)} min in total; --warmup must stay under the show)\n` +
  "  --dev             dev companion (the app's --perf-dev-companion): its loopback listener up, one hook burst\n" +
  `                    after ${String(PERF_DEV_HOOK_BURST_MS / 1000)} s, one MCP call that loads the SDK after ${String(PERF_DEV_MCP_CALL_MS / 1000)} s; the verdict is on the window\n` +
  `                    from ${String(DEV_SETTLE_S)} s after that call (--warmup must stay under the burst)\n` +
  '  --ci-repo=<path>  with --dev: also pick that GitHub repo folder and poll its CI (needs a gh login)\n' +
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
  /** App `--perf-dev-companion`: listener, hook burst, one MCP call (M4-23). */
  readonly dev: boolean;
  /** `--ci-repo=<path>` (with `dev`): the folder the app's watcher polls, as given (resolved by `tools/perf.ts`). */
  readonly ciRepo?: string;
  readonly warmupS: number;
  readonly durationS: number;
  /** Built-in pack id; absent = the app's default character. */
  readonly character?: string;
}

/** Longest seconds value accepted (one hour). */
const MAX_SECONDS = 3600;
/** Longest piece of an argv value echoed into an error. */
const ECHO_MAX = 64;
const VALUE_FLAGS = ['character', 'warmup', 'duration', 'ci-repo'] as const;
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...VALUE_FLAGS.map((f) => `--${f}`),
  '--skip-build',
  '--compat-mode',
  '--walk',
  '--ai-load',
  '--ai-unload',
  '--dev',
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
        dev: { type: 'boolean', multiple: true },
        'ci-repo': { type: 'string', multiple: true },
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
  once('dev', values.dev);
  once('ci-repo', values['ci-repo']);
  const aiLoad = values['ai-load']?.[0] === true;
  const aiUnload = values['ai-unload']?.[0] === true;
  if (aiLoad && aiUnload) throw new UsageError('use either --ai-load or --ai-unload');
  const dev = values.dev?.[0] === true;
  if (dev && (aiLoad || aiUnload)) throw new UsageError('use --dev without --ai-load / --ai-unload');
  const [ciRepo] = values['ci-repo'] ?? [];
  if (ciRepo !== undefined && !dev) throw new UsageError('--ci-repo needs --dev');
  if (ciRepo === '') throw new UsageError('--ci-repo=<path>: needs a folder');
  const [rawCharacter] = values.character ?? [];
  const character = rawCharacter === undefined ? undefined : toBuiltinId(rawCharacter);
  if (rawCharacter !== undefined && character === undefined) {
    throw new UsageError(`--character=${shown(rawCharacter)} is not a built-in id`);
  }
  const warmupS = seconds('warmup', values.warmup?.[0], DEFAULTS.warmupS);
  if (aiUnload && warmupS * 1000 >= PERF_AI_UNLOAD_SHOW_MS) {
    throw new UsageError(
      `--warmup=${String(warmupS)} with --ai-unload: must be under the ${String(PERF_AI_UNLOAD_SHOW_MS / 1000)} s bubble show`,
    );
  }
  if (dev && warmupS * 1000 >= PERF_DEV_HOOK_BURST_MS) {
    throw new UsageError(
      `--warmup=${String(warmupS)} with --dev: must be under the ${String(PERF_DEV_HOOK_BURST_MS / 1000)} s hook burst`,
    );
  }
  return {
    help: wantsHelp({ values }),
    skipBuild: values['skip-build']?.[0] === true,
    compat: values['compat-mode']?.[0] === true,
    walk: values.walk?.[0] === true,
    aiLoad,
    aiUnload,
    dev,
    ...(ciRepo === undefined ? {} : { ciRepo }),
    warmupS,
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
  /** `--dev`: the dev companion (idle budget, M4 criterion 8). */
  readonly dev?: boolean;
  /** `--dev --ci-repo=`: the watcher polls too. */
  readonly ci?: boolean;
}

/**
 * SPEC §1 budgets (ADR 007): CPU avg of all processes — under 2 %, under 3 % in compat mode (software rendering,
 * D-48) — and the private-bytes sum avg — idle 280 MB, AI loaded (the chat bubble open with its worker, D-41) 350 MB
 * (D-46), dev companion on after its first MCP call (the SDK stays loaded) 295 MB (D-53).
 */
export const PERF_BUDGET = {
  cpuPercent: 2,
  compatCpuPercent: 3,
  idleMemoryMb: 280,
  aiLoadedMemoryMb: 350,
  devMemoryMb: 295,
} as const;

/** The budget that applies to a mode and the decisions it comes from (for the report). */
export interface ModeBudget {
  readonly cpuPercent: number;
  readonly memoryMb: number;
  readonly basis: string;
}

/**
 * A mode's budget: compat mode has its own CPU budget (any compat run); AI loaded its own memory; the unload check
 * measures idle again (after the unload), so it gets the idle memory budget; the dev companion (verdict window after
 * its first MCP call) its own (D-53). `--dev` excludes the AI switches (`parsePerfArgs`).
 */
export function perfBudget(mode: PerfMode): ModeBudget {
  const aiLoaded = mode.aiLoad === true;
  const dev = mode.dev === true;
  return {
    cpuPercent: mode.compat ? PERF_BUDGET.compatCpuPercent : PERF_BUDGET.cpuPercent,
    memoryMb: aiLoaded ? PERF_BUDGET.aiLoadedMemoryMb : dev ? PERF_BUDGET.devMemoryMb : PERF_BUDGET.idleMemoryMb,
    basis: [
      'SPEC §1',
      ...(mode.compat ? ['D-48 compat mode'] : []),
      ...(aiLoaded ? ['D-46 AI loaded'] : []),
      ...(dev ? ['M4 criterion 8 dev companion, D-53'] : []),
    ].join(', '),
  };
}

export type PerfVerdict = 'within budget' | 'OVER BUDGET';

/** CPU avg strictly under the mode's CPU budget and the private-bytes sum avg at most its memory budget. */
export function perfVerdict(
  measured: { readonly cpuAvg: number; readonly privAvgMb: number },
  mode: PerfMode,
): PerfVerdict {
  const budget = perfBudget(mode);
  return measured.cpuAvg < budget.cpuPercent && measured.privAvgMb <= budget.memoryMb ? 'within budget' : 'OVER BUDGET';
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
    mode?.dev === true ? '-dev' : '',
    mode?.ci === true ? '-ci' : '',
  ].join('');
  return `${date}-${name}${suffix}.md`;
}

/** The app's own switches for a mode (fixed strings, nothing interpolated). */
export function perfAppFlags({ compat, walk, aiLoad = false, aiUnload = false, dev = false }: PerfMode): string[] {
  return [
    ...(compat ? ['--compat-mode'] : []),
    ...(walk ? ['--perf-walk'] : []),
    ...(aiLoad ? ['--perf-ai-load'] : []),
    ...(aiUnload ? ['--perf-ai-unload'] : []),
    ...(dev ? ['--perf-dev-companion'] : []),
  ];
}

/** `--dev --ci-repo=`: the app switch naming the (resolved, absolute) repo folder. */
export const perfCiRepoFlag = (folder: string): string => `--perf-dev-ci-repo=${folder}`;

/** A step of the `--dev` timeline (M4-23), in order; `ci` only with `--ci-repo`. */
export type DevMark = 'listening' | 'burst' | 'mcp' | 'ci';

const DEV_MARKS: ReadonlyMap<string, DevMark> = new Map([
  [PERF_DEV_LOG.listening, 'listening'],
  [PERF_DEV_LOG.burst, 'burst'],
  [PERF_DEV_LOG.mcp, 'mcp'],
  [PERF_DEV_LOG.ciWatching, 'ci'],
]);

/** The dev step an app log line marks (`main/companion/perf-companion.ts` logs them), or undefined. */
export const devMark = (line: string): DevMark | undefined => DEV_MARKS.get(line);

const DEV_FAILURES = [
  PERF_DEV_LOG.listenFailed,
  PERF_DEV_LOG.burstFailed,
  PERF_DEV_LOG.mcpFailed,
  PERF_DEV_LOG.ciFailed,
] as const;

/** An app log line that means the dev run went wrong (`ciFailed` carries a code after it): the run fails. */
export const devFailure = (line: string): boolean =>
  DEV_FAILURES.some((failed) => line === failed || line.startsWith(`${failed}:`));

/** The sampler times (ms) of the dev steps. */
export interface DevTimeline {
  readonly listening: number;
  readonly burst: number;
  readonly mcp: number;
}

/**
 * The timeline when listening → burst → MCP call were logged in order (and, with `ci`, the watcher started); undefined
 * (the run fails) otherwise.
 */
export function devTimeline(marks: ReadonlyMap<DevMark, number>, ci: boolean): DevTimeline | undefined {
  const listening = marks.get('listening');
  const burst = marks.get('burst');
  const mcp = marks.get('mcp');
  if (listening === undefined || burst === undefined || mcp === undefined) return undefined;
  if (ci && !marks.has('ci')) return undefined;
  return listening <= burst && burst <= mcp ? { listening, burst, mcp } : undefined;
}

/** After the build: the measured pack must be one the unpacked app ships (`shipped` = its characters folders). */
export function checkShipped(id: string, shipped: readonly string[]): void {
  if (!shipped.includes(id)) {
    throw new UsageError(`--character=${id}: the unpacked build ships no such pack (has: ${shipped.join(', ')})`);
  }
}

const COLD_START = /^\[ai\] perf-ai-load #\d+\/\d+: .*, cold start (\d+) ms$/;
const BUBBLE_SHOW = /^\[ai\] perf-chat: bubble first show (\d+) ms/;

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
  [PERF_AI_UNLOAD_LOG.closed, 'closed'],
  [PERF_AI_UNLOAD_LOG.windowGone, 'window-gone'],
  [PERF_AI_UNLOAD_LOG.unloaded, 'unloaded'],
]);

/** The unload step an app log line marks (`main/ai-host/perf-unload.ts` logs them), or undefined. */
export const unloadMark = (line: string): UnloadMark | undefined => UNLOAD_MARKS.get(line);

const UNLOAD_FAILURES: ReadonlySet<string> = new Set([
  PERF_AI_UNLOAD_LOG.notStarted,
  PERF_AI_UNLOAD_LOG.userActivity,
  PERF_AI_UNLOAD_LOG.closeFailed,
  PERF_AI_UNLOAD_LOG.lostBeforeClose,
  PERF_AI_UNLOAD_LOG.lostBeforeWindowGone,
  PERF_CHAT_LOG.notOpened,
]);

/** An app log line that means the unload check went wrong: the run fails instead of measuring a bogus window. */
export const unloadFailure = (line: string): boolean => UNLOAD_FAILURES.has(line);

/** The sampler times (ms) of the three unload steps. */
export interface UnloadTimeline {
  readonly closed: number;
  readonly windowGone: number;
  readonly unloaded: number;
}

/** The timeline when every step was logged in order; undefined (the run fails) otherwise. */
export function unloadTimeline(marks: ReadonlyMap<UnloadMark, number>): UnloadTimeline | undefined {
  const closed = marks.get('closed');
  const windowGone = marks.get('window-gone');
  const unloaded = marks.get('unloaded');
  if (closed === undefined || windowGone === undefined || unloaded === undefined) return undefined;
  return closed <= windowGone && windowGone <= unloaded ? { closed, windowGone, unloaded } : undefined;
}
