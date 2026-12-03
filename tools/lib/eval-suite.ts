// One eval case end to end (load → run → check → result) and the case directory (plan M2-25). Shared by
// `tools/eval.ts` and the harness self-test.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCase } from './eval-check.ts';
import { CaseError, loadCase, type LoadedCase } from './eval-case.ts';
import { addTokens, ZERO_TOKENS, type CaseResult } from './eval-report.ts';
import { modeFor, runCase, type EvalProvider } from './eval-run.ts';

/** Every `*.yaml` case file in `dir`, sorted by id; a file that does not load is returned as its error. */
export function loadCases(dir: string): (LoadedCase | { readonly id: string; readonly error: string })[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.yaml'))
    .sort()
    .map((name) => {
      const id = name.slice(0, -'.yaml'.length);
      try {
        return loadCase(id, readFileSync(join(dir, name), 'utf8'));
      } catch (error) {
        if (error instanceof CaseError) return { id, error: error.message };
        throw error;
      }
    });
}

/** Runs and checks one case under `provider`; a mode the live provider cannot run is a skip. */
export async function evaluateCase(loaded: LoadedCase, provider: EvalProvider): Promise<CaseResult> {
  const { id, case: c } = loaded;
  const startedAt = performance.now();
  const base = { id, character: c.character };
  const mode = modeFor(c, provider);
  if (mode === undefined) {
    return {
      ...base,
      mode: '-',
      status: 'skip',
      messages: [`replyMode ${c.replyMode ?? '?'} is not this provider's mode`],
      tokens: ZERO_TOKENS,
      steps: 0,
      costMicroUsd: 0,
      ms: 0,
    };
  }
  let run;
  try {
    run = await runCase(c, provider, mode);
  } catch (error) {
    return {
      ...base,
      mode,
      status: 'fail',
      messages: [`harness error: ${error instanceof Error ? error.message : String(error)}`],
      tokens: ZERO_TOKENS,
      steps: 0,
      costMicroUsd: 0,
      ms: performance.now() - startedAt,
    };
  }
  const messages = checkCase(c, run);
  const usage = run.turns.flatMap((t) => t.usage);
  return {
    ...base,
    mode,
    status: messages.length === 0 ? 'pass' : 'fail',
    messages,
    tokens: usage.reduce(addTokens, ZERO_TOKENS),
    steps: usage.length,
    costMicroUsd: run.turns.reduce((sum, t) => sum + t.costMicroUsd, 0),
    ms: performance.now() - startedAt,
  };
}
