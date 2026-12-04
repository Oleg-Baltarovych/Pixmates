// One eval case end to end (load → run → check → result), the case directory, and the whole `pnpm eval` run (filter,
// run, spend cap, report files, exit code) (plan M2-25). Shared by `tools/eval.ts` and the harness self-test.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVAL_USAGE, parseEvalArgs, shortCharacter } from './eval-args.ts';
import { checkCase } from './eval-check.ts';
import { CASE_LIMITS, CaseError, loadCase, type LoadedCase } from './eval-case.ts';
import { addTokens, renderReport, ZERO_TOKENS, type CaseResult, type EvalReport } from './eval-report.ts';
import { liveSkipReason, modeFor, runCase, type CaseRun, type EvalProvider } from './eval-run.ts';

export type LoadResult = LoadedCase | { readonly id: string; readonly error: string };

/** Every `*.yaml` case file in `dir`, sorted by id; a file that does not load is returned as its error. */
export function loadCases(dir: string): LoadResult[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.yaml'))
    .sort()
    .map((name) => {
      const id = name.slice(0, -'.yaml'.length);
      const path = join(dir, name);
      // Measured on disk before anything is read.
      if (statSync(path).size > CASE_LIMITS.fileBytesMax) {
        return { id, error: `${id}: larger than ${String(CASE_LIMITS.fileBytesMax)} bytes` };
      }
      try {
        return loadCase(id, readFileSync(path, 'utf8'));
      } catch (error) {
        if (error instanceof CaseError) return { id, error: error.message };
        throw error;
      }
    });
}

const EMPTY = { tokens: ZERO_TOKENS, steps: 0, turns: 0, usage: [], lengthFinishes: 0, costMicroUsd: 0 } as const;

/** The usage part of a result: totals, per turn and step, and the cache probe. */
function usageOf(
  run: CaseRun,
): Pick<CaseResult, 'tokens' | 'steps' | 'turns' | 'usage' | 'lengthFinishes' | 'cacheProbe' | 'costMicroUsd'> {
  const steps = run.turns.flatMap((t) => t.usage);
  // One model call per step (no SDK retries): the turn's n-th recorded call is its step n.
  const usage = run.turns.map((t) => ({
    turn: t.index,
    newConversation: t.newConversation,
    steps: t.usage.map(({ step, usage: u }) => ({
      step,
      input: u.inputTokens,
      cacheRead: u.cacheReadTokens,
      cacheWrite: u.cacheWriteTokens,
      output: u.outputTokens,
      reasoning: u.reasoningTokens,
      finish: t.modelCalls[step]?.finishReason ?? null,
    })),
  }));
  const second = run.turns.filter((t) => t.newConversation)[1];
  const probe = second?.usage.find((u) => u.step === 0)?.usage.cacheReadTokens;
  return {
    tokens: steps.map((s) => s.usage).reduce(addTokens, ZERO_TOKENS),
    steps: steps.length,
    turns: run.turns.length,
    usage,
    lengthFinishes: usage.flatMap((t) => t.steps).filter((step) => step.finish === 'length').length,
    ...(probe === undefined ? {} : { cacheProbe: probe }),
    costMicroUsd: run.turns.reduce((sum, t) => sum + t.costMicroUsd, 0),
  };
}

/** Runs and checks one case under `provider`; a case the live provider cannot run is a skip with its reason. */
export async function evaluateCase(loaded: LoadedCase, provider: EvalProvider): Promise<CaseResult> {
  const { id, case: c } = loaded;
  const startedAt = performance.now();
  // The mock is deterministic: its report carries no timings.
  const timed = (): { ms?: number } => (provider.kind === 'mock' ? {} : { ms: performance.now() - startedAt });
  const base = { id, character: c.character };
  const skip = (reason: string): CaseResult => ({ ...base, mode: '-', status: 'skip', messages: [reason], ...EMPTY });
  const liveSkip = provider.kind === 'mock' ? undefined : liveSkipReason(c);
  if (liveSkip !== undefined) return skip(liveSkip);
  const mode = modeFor(c, provider);
  if (mode === undefined) return skip(`replyMode ${c.replyMode ?? '?'} is not this provider's mode`);
  let run;
  try {
    run = await runCase(c, provider, mode);
  } catch (error) {
    return {
      ...base,
      mode,
      status: 'fail',
      messages: [`harness error: ${error instanceof Error ? error.message : String(error)}`],
      ...EMPTY,
      ...timed(),
    };
  }
  const messages = checkCase(c, run);
  return {
    ...base,
    mode,
    status: messages.length === 0 ? 'pass' : 'fail',
    messages,
    ...usageOf(run),
    ...timed(),
  };
}

export interface SuiteOptions {
  readonly casesDir: string;
  readonly reportsDir: string;
  /** The report's date (`YYYY-MM-DD`). */
  readonly date: string;
  readonly log: (line: string) => void;
}

export interface SuiteOutcome {
  readonly results: readonly CaseResult[];
  /** 0 = every case passed or skipped; 1 = a failed / invalid case, no case matched, or the spend cap stopped it. */
  readonly exitCode: 0 | 1;
  /** The report path without its extension (absent when no case matched). */
  readonly report?: string;
}

/** `pnpm eval` after the command line: throws `UsageError` (exit 2) on bad arguments. */
export async function runEval(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  options: SuiteOptions,
): Promise<SuiteOutcome> {
  const args = parseEvalArgs(argv, env);
  const { log } = options;
  if (args.help) {
    log(EVAL_USAGE);
    return { results: [], exitCode: 0 };
  }
  const results: CaseResult[] = [];
  let stopped: string | undefined;
  let spent = 0;
  for (const loaded of loadCases(options.casesDir)) {
    if (args.caseGlob !== undefined && !args.caseGlob.test(loaded.id)) continue;
    if ('error' in loaded) {
      results.push({
        id: loaded.id,
        character: '-',
        mode: '-',
        status: 'fail',
        messages: [`invalid case: ${loaded.error}`],
        ...EMPTY,
      });
      log(`FAIL ${loaded.id} (invalid case)`);
      log(`     ${loaded.error}`);
      continue;
    }
    if (args.character !== undefined && loaded.case.character !== args.character) continue;
    const result = await evaluateCase(loaded, args.provider);
    results.push(result);
    const tag = result.status === 'pass' ? 'PASS' : result.status === 'fail' ? 'FAIL' : 'SKIP';
    log(`${tag} ${result.id} (${shortCharacter(result.character)}, ${result.mode})`);
    for (const message of result.messages) log(`     ${message}`);
    spent += result.costMicroUsd;
    if (args.provider.kind !== 'mock' && spent > args.maxCostMicroUsd) {
      stopped = `spend cap: $${(spent / 1_000_000).toFixed(6)} after ${result.id} > $${(args.maxCostMicroUsd / 1_000_000).toFixed(6)} (--max-cost)`;
      log(`STOP ${stopped}`);
      break;
    }
  }
  if (results.length === 0) {
    log('no case matched');
    return { results, exitCode: 1 };
  }
  const report: EvalReport = {
    provider: args.name,
    date: options.date,
    results,
    ...(stopped === undefined ? {} : { stopped }),
  };
  mkdirSync(options.reportsDir, { recursive: true });
  const name = [options.date, args.name, ...(args.filterSlug === undefined ? [] : [args.filterSlug])].join('-');
  const file = join(options.reportsDir, name);
  writeFileSync(`${file}.md`, renderReport(report));
  writeFileSync(`${file}.json`, `${JSON.stringify(report, null, 2)}\n`);
  const passed = results.filter((r) => r.status === 'pass').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  log(
    `\n${String(passed)}/${String(results.length)} passed, ${String(skipped)} skipped, ${String(failed)} failed → ${file}.md`,
  );
  return { results, exitCode: failed > 0 || stopped !== undefined ? 1 : 0, report: file };
}
