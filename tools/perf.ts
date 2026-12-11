// `pnpm perf` (plan M0-08, SPEC §1 budget): builds the unpacked app, launches it with a fixed seed, samples CPU and
// memory of the whole Electron process tree at 1 Hz and writes reports/perf/<date>-<character>.md. Exit 1 over budget.
// Windows only. No dependencies: one long-running PowerShell sampler (Win32_Process tree + Get-Process counters).
// Not via Playwright: the EnableNodeCliInspectArguments fuse is off, so `_electron` cannot drive the build.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { AI_UNLOAD_IDLE_MS, CHAT_KEEP_HIDDEN_MS } from '../src/content/ai.ts';
import { PERF_DEV_HOOK_BURST_MS, PERF_DEV_MCP_CALL_MS } from '../src/content/dev.ts';
import { PERF_AI_UNLOAD_SHOW_MS } from '../src/main/ai-host/perf-unload.ts';
import { runCli, UsageError } from './lib/cli.ts';
import {
  checkShipped,
  coldStartSummary,
  DEV_SETTLE_S,
  devFailure,
  devMark,
  devTimeline,
  type DevMark,
  type DevTimeline,
  parsePerfArgs,
  perfAppFlags,
  perfBudget,
  perfCiRepoFlag,
  PERF_USAGE,
  perfReportName,
  perfVerdict,
  UNLOAD_SETTLE_S,
  unloadFailure,
  unloadMark,
  unloadTimeline,
  type UnloadMark,
  type UnloadTimeline,
} from './lib/perf-args.ts';

// Memory is checked on the private-bytes sum (avg) (ADR 007); working set is reported alongside. Budgets:
// `PERF_BUDGET` / `perfBudget` (CPU 2 %, compat 3 % D-48; idle 280 MB, AI loaded 350 MB D-46, dev companion 295 MB D-53).
/** `--ai-unload`: slack on top of the product timers before the run gives up waiting for the unload. */
const UNLOAD_SLACK_S = 120;
/** Every child-process call is bounded (rules/security.md, tools/ exception). */
const TIMEOUT_MS = { build: 10 * 60_000, short: 30_000 } as const;
/** How much of the app's `[ai]` output a report keeps. */
const AI_LOG_MAX = { lines: 10, chars: 300 } as const;
/** How much of the app's `[companion]` output a `--dev` report keeps. */
const DEV_LOG_MAX = { lines: 12, chars: 200 } as const;
const root = path.resolve(import.meta.dirname, '..');
const exe = path.join(root, 'release', 'win-unpacked', 'Pixmates.exe');
const shippedRoot = path.join(root, 'release', 'win-unpacked', 'resources', 'characters');

interface Proc {
  readonly pid: number;
  readonly type: string;
  readonly cpuMs: number;
  readonly ws: number;
  readonly priv: number;
}
interface Sample {
  readonly t: number;
  readonly procs: readonly Proc[];
}

// Emits one JSON line per second: elapsed ms and every process in the tree under $rootPid.
const SAMPLER = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($true) {
  $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine
  $tree = @{}; $tree[[uint32]$env:PERF_ROOT_PID] = $true
  do { $added = $false
    foreach ($p in $all) { if (-not $tree.ContainsKey([uint32]$p.ProcessId) -and $tree.ContainsKey([uint32]$p.ParentProcessId)) { $tree[[uint32]$p.ProcessId] = $true; $added = $true } }
  } while ($added)
  $cmd = @{}; foreach ($p in $all) { $cmd[[uint32]$p.ProcessId] = $p.CommandLine }
  $procs = foreach ($id in $tree.Keys) {
    $g = Get-Process -Id $id
    if ($g) {
      $type = 'browser'; if ($cmd[$id] -match '--type=([\w-]+)') { $type = $Matches[1] }
      if ($cmd[$id] -match '--utility-sub-type=([\w.-]+)') { $type = "$type ($($Matches[1]))" }
      [pscustomobject]@{ pid = [int]$id; type = $type; cpuMs = $g.TotalProcessorTime.TotalMilliseconds; ws = $g.WorkingSet64; priv = $g.PrivateMemorySize64 }
    }
  }
  [Console]::Out.WriteLine((@{ t = $sw.ElapsedMilliseconds; procs = @($procs) } | ConvertTo-Json -Compress -Depth 4))
  Start-Sleep -Milliseconds (1000 - ($sw.ElapsedMilliseconds % 1000))
}
`;

function powerSource(): string {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', '(Get-CimInstance Win32_Battery | Select-Object -First 1).BatteryStatus'],
      { encoding: 'utf8', timeout: TIMEOUT_MS.short },
    ).trim();
    if (out === '') return 'AC (no battery)';
    return out === '2'
      ? 'AC (plugged in)'
      : `battery (BatteryStatus=${out}) — Windows throttles CPU, numbers are not representative`;
  } catch {
    return 'unknown';
  }
}

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
};
const mb = (bytes: number): number => bytes / 1024 / 1024;
const avg = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);

/** Private-bytes sum avg and per-type private avg (MB) over some samples. */
function privateStats(samples: readonly Sample[]): { sum: number; byType: Map<string, number>; procs: number } {
  const byType = new Map<string, number[]>();
  for (const s of samples) {
    for (const p of s.procs) byType.set(p.type, [...(byType.get(p.type) ?? []), p.priv]);
  }
  return {
    sum: mb(avg(samples.map((s) => s.procs.reduce((a, p) => a + p.priv, 0)))),
    byType: new Map([...byType].map(([type, v]) => [type, mb(avg(v))])),
    procs: samples.at(-1)?.procs.length ?? 0,
  };
}

interface Phase {
  readonly name: string;
  readonly samples: readonly Sample[];
}

const between = (samples: readonly Sample[], from: number, to: number): Sample[] =>
  samples.filter((s) => s.t >= from && s.t < to);
const span = (from: number, to: number): string =>
  `${String(Math.round(from / 1000))}–${String(Math.round(to / 1000))} s`;

/** One table of the private bytes (avg MB) per process type and phase of the run (`--ai-unload`, `--dev`). */
function phaseTable(heading: string, phases: readonly Phase[]): string[] {
  const stats = phases.map((ph) => privateStats(ph.samples));
  const types = [...new Set(stats.flatMap((st) => [...st.byType.keys()]))];
  const cell = (v: number | undefined): string => (v === undefined || Number.isNaN(v) ? '—' : v.toFixed(1));
  return [
    heading,
    '',
    `| Process type | ${phases.map((ph) => ph.name).join(' | ')} |`,
    `|---|${phases.map(() => '---').join('|')}|`,
    ...types.map((type) => `| ${type} | ${stats.map((st) => cell(st.byType.get(type))).join(' | ')} |`),
    `| **sum** | ${stats.map((st) => `**${cell(st.sum)}**`).join(' | ')} |`,
    `| processes | ${stats.map((st) => String(st.procs)).join(' | ')} |`,
    '',
  ];
}

/** `--ai-unload`: bubble shown → hidden → window gone → unloaded, each phase from its mark to the next. */
function unloadPhaseTable(
  samples: readonly Sample[],
  { closed, windowGone, unloaded }: UnloadTimeline,
  warmupMs: number,
  measured: readonly Sample[],
): string[] {
  return phaseTable(
    `Unload check, private avg MB per phase (${span(warmupMs, closed)} / ${span(closed, windowGone)} / ${span(windowGone, unloaded)} / ${String(measured.length)} samples after the unload + ${String(UNLOAD_SETTLE_S)} s):`,
    [
      { name: 'bubble shown, worker loaded', samples: between(samples, warmupMs, closed) },
      { name: 'bubble hidden, worker loaded', samples: between(samples, closed, windowGone) },
      { name: 'no chat window, worker loaded', samples: between(samples, windowGone, unloaded) },
      { name: 'unloaded (measured)', samples: measured },
    ],
  );
}

/** `--dev`: listening → after the hook burst → after the first MCP call (measured, from its settle on). */
function devPhaseTable(
  samples: readonly Sample[],
  { burst, mcp }: DevTimeline,
  warmupMs: number,
  measured: readonly Sample[],
): string[] {
  return phaseTable(
    `Dev companion, private avg MB per phase (${span(warmupMs, burst)} / ${span(burst, mcp)} / ${String(measured.length)} samples from ${String(DEV_SETTLE_S)} s after the MCP call):`,
    [
      { name: 'listening', samples: between(samples, warmupMs, burst) },
      { name: 'after the hook burst', samples: between(samples, burst, mcp) },
      { name: 'after the first MCP call (measured)', samples: measured },
    ],
  );
}

async function main(): Promise<void> {
  // Arguments first, so a usage error shows on any platform; then the Windows-only check.
  const { help, skipBuild, compat, walk, aiLoad, aiUnload, dev, ciRepo, warmupS, durationS, character } = parsePerfArgs(
    process.argv.slice(2),
  );
  const mode = { compat, walk, aiLoad, aiUnload, dev, ci: ciRepo !== undefined };
  if (help) {
    console.log(PERF_USAGE);
    return;
  }
  // The app's repo pick wants a drive-absolute folder; the tool resolves a relative one against the cwd first.
  const ciFolder = ciRepo === undefined ? undefined : path.resolve(ciRepo);
  if (ciFolder !== undefined && statSync(ciFolder, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new UsageError('--ci-repo=<path>: not a folder');
  }
  if (process.platform !== 'win32') throw new Error('pnpm perf measures the Windows build only');
  if (!skipBuild)
    execFileSync('pnpm dist:dir', { cwd: root, stdio: 'inherit', shell: 'cmd.exe', timeout: TIMEOUT_MS.build }); // fixed command, no arguments interpolated

  if (character !== undefined) {
    checkShipped(
      character,
      readdirSync(shippedRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name),
    );
  }
  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE']; // ignored by the RunAsNode fuse anyway; keep the launch clean
  // Own temp profile: a running `pnpm dev` or installed instance holds the single-instance lock of the default
  // userData, which would make the measured launch quit at once; it also keeps perf runs off real user data.
  const userData = mkdtempSync(path.join(os.tmpdir(), 'pixmates-perf-'));
  const extra = [
    ...(character === undefined ? [] : [`--character=${character}`]),
    ...perfAppFlags(mode),
    ...(ciFolder === undefined ? [] : [perfCiRepoFlag(ciFolder)]),
  ];
  const samples: Sample[] = [];
  /** The app's `[ai]` log lines (`--perf-ai-load` cold starts and bubble show), capped. */
  const aiLog: string[] = [];
  /** `--ai-unload`: sampler time (ms) of the last sample when each unload step was logged. */
  const marks = new Map<UnloadMark, number>();
  /** `--ai-unload`: the first app line saying the check went wrong (the run stops and fails). */
  let unloadFailed: string | undefined;
  /** `--dev`: the app's `[companion]` lines (statuses and timings only), capped. */
  const devLog: string[] = [];
  /** `--dev`: sampler time (ms) of the last sample when each dev step was logged. */
  const devMarks = new Map<DevMark, number>();
  /** `--dev`: the first app line saying the run went wrong (the run stops and fails). */
  let devFailed: string | undefined;
  const totalS = warmupS + durationS;
  /** `--ai-unload`: the run waits for the unload (bubble shown, then the product timers), then measures. */
  const deadlineS = aiUnload
    ? warmupS + (PERF_AI_UNLOAD_SHOW_MS + CHAT_KEEP_HIDDEN_MS + AI_UNLOAD_IDLE_MS) / 1000 + UNLOAD_SLACK_S + durationS
    : dev
      ? PERF_DEV_MCP_CALL_MS / 1000 + DEV_SETTLE_S + UNLOAD_SLACK_S + durationS
      : totalS + 60;
  let app: ReturnType<typeof spawn> | undefined;
  let sampler: ReturnType<typeof spawn> | undefined;
  // Cleanup must also run on Ctrl+C: `finally` does not run when the process is killed by a signal.
  const cleanup = (): void => {
    sampler?.kill();
    if (app?.pid !== undefined) {
      try {
        execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore', timeout: TIMEOUT_MS.short });
      } catch {
        // the app may already have exited
      }
    }
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };
  const onSigint = (): void => {
    cleanup();
    process.exit(130);
  };
  process.once('SIGINT', onSigint);
  try {
    // Spawn inside `try`, so a failed spawn still removes the temp profile.
    const started = spawn(exe, ['--perf-seed=1', `--user-data-dir=${userData}`, ...extra], {
      cwd: root,
      env,
      // stdout is read for the `[ai]` cold-start line of `--perf-ai-load` (M2-02); everything else is dropped.
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    app = started;
    if (started.pid === undefined) throw new Error(`could not start ${exe}`);
    createInterface({ input: started.stdout }).on('line', (line) => {
      if (line.startsWith('[ai] ') && aiLog.length < AI_LOG_MAX.lines) aiLog.push(line.slice(0, AI_LOG_MAX.chars));
      const mark = unloadMark(line);
      if (mark !== undefined && !marks.has(mark)) marks.set(mark, samples.at(-1)?.t ?? 0);
      if (aiUnload && unloadFailed === undefined && unloadFailure(line)) unloadFailed = line;
      if (dev && line.startsWith('[companion] ') && devLog.length < DEV_LOG_MAX.lines) {
        devLog.push(line.slice(0, DEV_LOG_MAX.chars));
      }
      const step = dev ? devMark(line) : undefined;
      if (step !== undefined && !devMarks.has(step)) devMarks.set(step, samples.at(-1)?.t ?? 0);
      if (dev && devFailed === undefined && devFailure(line)) devFailed = line.slice(0, DEV_LOG_MAX.chars);
    });
    const sampling = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SAMPLER], {
      env: { ...env, PERF_ROOT_PID: String(started.pid) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    sampler = sampling;
    console.log(
      aiUnload
        ? `[perf] unload check: waiting up to ${String(Math.round(deadlineS / 60))} min for the worker to unload, then measuring ${String(durationS)} s …`
        : dev
          ? `[perf] dev companion: hook burst at ${String(PERF_DEV_HOOK_BURST_MS / 1000)} s, MCP call at ${String(PERF_DEV_MCP_CALL_MS / 1000)} s after listening, then measuring ${String(durationS)} s …`
          : `[perf] warm-up ${String(warmupS)} s, measuring ${String(durationS)} s …`,
    );
    await new Promise<void>((resolve) => {
      // Overall deadline: never hang if the sampler dies while the app keeps running.
      const deadline = setTimeout(resolve, deadlineS * 1000);
      const done = (): void => {
        clearTimeout(deadline);
        resolve();
      };
      const lines = createInterface({ input: sampling.stdout });
      lines.on('line', (line) => {
        let parsed: Sample;
        try {
          parsed = JSON.parse(line) as Sample;
        } catch {
          return; // ignore a malformed sampler line
        }
        samples.push(parsed);
        if (unloadFailed !== undefined || devFailed !== undefined) done();
        const unloadedAt = marks.get('unloaded');
        const mcpAt = devMarks.get('mcp');
        const endMs = aiUnload
          ? unloadedAt === undefined
            ? Infinity
            : unloadedAt + (UNLOAD_SETTLE_S + durationS) * 1000
          : dev
            ? mcpAt === undefined
              ? Infinity
              : mcpAt + (DEV_SETTLE_S + durationS) * 1000
            : totalS * 1000;
        if (parsed.t >= endMs) done();
      });
      started.on('exit', done);
    });
  } finally {
    process.removeListener('SIGINT', onSigint);
    cleanup();
  }

  if (unloadFailed !== undefined) throw new Error(`the unload check failed: ${unloadFailed}`);
  const timeline = aiUnload ? unloadTimeline(marks) : undefined;
  if (aiUnload && timeline === undefined) {
    throw new Error(`the AI worker did not unload in order (logged: ${aiLog.join('; ') || 'nothing'})`);
  }
  if (devFailed !== undefined) throw new Error(`the dev companion run failed: ${devFailed}`);
  const devSteps = dev ? devTimeline(devMarks, ciFolder !== undefined) : undefined;
  if (dev && devSteps === undefined) {
    throw new Error(`the dev companion steps did not run in order (logged: ${devLog.join('; ') || 'nothing'})`);
  }
  const measureFrom =
    timeline !== undefined
      ? timeline.unloaded + UNLOAD_SETTLE_S * 1000
      : devSteps !== undefined
        ? devSteps.mcp + DEV_SETTLE_S * 1000
        : warmupS * 1000;
  const measured = samples.filter((s) => s.t >= measureFrom);
  if (measured.length < 2) throw new Error('the app exited before the measurement window');
  const cores = os.availableParallelism();
  const cpu: number[] = [];
  for (let i = 1; i < measured.length; i++) {
    const prev = measured[i - 1];
    const cur = measured[i];
    if (!prev || !cur) continue;
    let delta = 0;
    for (const p of cur.procs) {
      const before = prev.procs.find((q) => q.pid === p.pid);
      if (before) delta += Math.max(0, p.cpuMs - before.cpuMs);
    }
    cpu.push((delta / ((cur.t - prev.t) * cores)) * 100);
  }
  const wsTotals = measured.map((s) => s.procs.reduce((a, p) => a + p.ws, 0));
  const privTotals = measured.map((s) => s.procs.reduce((a, p) => a + p.priv, 0));
  const byType = new Map<string, { ws: number[]; priv: number[] }>();
  for (const s of measured) {
    for (const p of s.procs) {
      const entry = byType.get(p.type) ?? { ws: [], priv: [] };
      entry.ws.push(p.ws);
      entry.priv.push(p.priv);
      byType.set(p.type, entry);
    }
  }
  const processCount = measured.at(-1)?.procs.length ?? 0;

  const cpuAvg = avg(cpu);
  const cpuP95 = percentile(cpu, 95);
  const cpuMax = Math.max(0, ...cpu);
  const ws = { avg: mb(avg(wsTotals)), p95: mb(percentile(wsTotals, 95)), max: mb(Math.max(0, ...wsTotals)) };
  const priv = { avg: mb(avg(privTotals)), p95: mb(percentile(privTotals, 95)), max: mb(Math.max(0, ...privTotals)) };
  const verdict = perfVerdict({ cpuAvg, privAvgMb: priv.avg }, mode);
  const budget = perfBudget(mode);
  const date = new Date().toISOString().slice(0, 10);
  const report = [
    `# Perf — ${date} — ${walk ? 'walking' : 'idle'} ${character ?? 'default character'}${compat ? ' — compat mode' : ''}${aiLoad ? ' — AI loaded' : ''}${aiUnload ? ' — after the AI unload' : ''}${dev ? ' — dev companion' : ''}${ciFolder === undefined ? '' : ' + CI watcher'}`,
    '',
    `- Build: release/win-unpacked (electron-builder --dir, fuses on), \`${['--perf-seed=1', ...perfAppFlags(mode)].join(' ')}\``,
    `- Machine: ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${String(cores)} logical cores, ${String(Math.round(mb(os.totalmem())))} MB RAM, Windows ${os.release()}`,
    `- Power: ${powerSource()}`,
    aiUnload
      ? `- Unload check: bubble open + the chat's worker loaded, closed at ${String(PERF_AI_UNLOAD_SHOW_MS / 1000)} s; window destroyed after ${String(CHAT_KEEP_HIDDEN_MS / 1000)} s hidden, worker unloaded ${String(AI_UNLOAD_IDLE_MS / 1000)} s later; measured ${String(durationS)} s from ${String(UNLOAD_SETTLE_S)} s after the unload at 1 Hz (${String(measured.length)} samples), ${String(processCount)} processes`
      : `- Warm-up ${String(warmupS)} s, measured ${String(durationS)} s at 1 Hz (${String(measured.length)} samples), ${String(processCount)} processes`,
    `- Budget (${budget.basis}): CPU < ${String(budget.cpuPercent)} % (avg), memory ≤ ${String(budget.memoryMb)} MB (private-bytes sum of all processes, avg)`,
    ...(dev
      ? [
          `- Dev companion: own loopback listener (per-run token), hook burst ${String(PERF_DEV_HOOK_BURST_MS / 1000)} s and one MCP call (SDK load) ${String(PERF_DEV_MCP_CALL_MS / 1000)} s after it listens${ciFolder === undefined ? '' : '; CI watcher polling the --ci-repo folder'}; verdict window from ${String(DEV_SETTLE_S)} s after the MCP call`,
          `- Dev companion log: ${devLog.map((l) => `\`${l}\``).join('; ')}`,
        ]
      : []),
    ...(aiLoad
      ? [
          `- ${coldStartSummary(aiLog) ?? 'AI worker cold start: not logged'}`,
          `- AI worker log: ${aiLog.length > 0 ? aiLog.map((l) => `\`${l}\``).join('; ') : 'none (the worker did not report)'}`,
        ]
      : []),
    '- Memory metric: the verdict uses the **private-bytes sum (avg)** (ADR 007); working set is shown alongside (it double-counts shared pages).',
    '',
    ...(timeline === undefined ? [] : unloadPhaseTable(samples, timeline, warmupS * 1000, measured)),
    ...(devSteps === undefined ? [] : devPhaseTable(samples, devSteps, warmupS * 1000, measured)),
    '| Metric | avg | p95 | max |',
    '|---|---|---|---|',
    `| CPU, % | ${cpuAvg.toFixed(2)} | ${cpuP95.toFixed(2)} | ${cpuMax.toFixed(2)} |`,
    `| Private bytes, sum, MB — budget metric | ${priv.avg.toFixed(1)} | ${priv.p95.toFixed(1)} | ${priv.max.toFixed(1)} |`,
    `| Working set, sum, MB | ${ws.avg.toFixed(1)} | ${ws.p95.toFixed(1)} | ${ws.max.toFixed(1)} |`,
    '',
    '| Process type | WS avg MB | Private avg MB |',
    '|---|---|---|',
    ...[...byType].map(([type, v]) => `| ${type} | ${mb(avg(v.ws)).toFixed(1)} | ${mb(avg(v.priv)).toFixed(1)} |`),
    '',
    `**Verdict: ${verdict}** (CPU avg ${cpuAvg.toFixed(2)} %, private bytes avg ${priv.avg.toFixed(1)} MB; working set avg ${ws.avg.toFixed(1)} MB for reference).`,
    '',
  ].join('\n');
  const dir = path.join(root, 'reports', 'perf');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, perfReportName(date, character, mode));
  writeFileSync(file, report);
  console.log(report);
  console.log(`[perf] report: ${file}`);
  if (verdict !== 'within budget') process.exitCode = 1;
}

await runCli(PERF_USAGE, main);
