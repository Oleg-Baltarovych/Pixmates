// `pnpm eval` (SPEC §6.7, plan M2-25): runs `evals/cases/*.yaml` through the app's own chat pipeline — main's turn
// planning and prompt assembly, the AI worker's turn runner, the tool host and the call guard (`tools/lib/eval-run.ts`)
// — on the scripted mock model (default, offline, deterministic) or, with `--live`, a live provider. Writes
// `reports/evals/<UTC date>-<provider>.md` + `.json`. Exit 1 when a case fails or a case file is invalid, 2 on a usage
// error. Live runs cost money or need a local model: owner approval only (`/prompt-eval`).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// As in the worker entry: string model ids are refused (no Vercel gateway), SDK warnings are off.
import '../src/main/ai/install-guard.ts';
import { runCli } from './lib/cli.ts';
import { EVAL_USAGE, parseEvalArgs, shortCharacter } from './lib/eval-args.ts';
import { renderReport, ZERO_TOKENS, type CaseResult } from './lib/eval-report.ts';
import { evaluateCase, loadCases } from './lib/eval-suite.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CASES_DIR = join(ROOT, 'evals', 'cases');
const REPORTS_DIR = join(ROOT, 'reports', 'evals');

await runCli(EVAL_USAGE, async () => {
  const args = parseEvalArgs(process.argv.slice(2), process.env);
  if (args.help) {
    console.log(EVAL_USAGE);
    return;
  }
  const results: CaseResult[] = [];
  for (const loaded of loadCases(CASES_DIR)) {
    if (args.caseGlob !== undefined && !args.caseGlob.test(loaded.id)) continue;
    if ('error' in loaded) {
      results.push({
        id: loaded.id,
        character: '-',
        mode: '-',
        status: 'fail',
        messages: [`invalid case: ${loaded.error}`],
        tokens: ZERO_TOKENS,
        steps: 0,
        costMicroUsd: 0,
        ms: 0,
      });
      console.log(`FAIL ${loaded.id} (invalid case)`);
      console.log(`     ${loaded.error}`);
      continue;
    }
    if (args.character !== undefined && loaded.case.character !== args.character) continue;
    const result = await evaluateCase(loaded, args.provider);
    results.push(result);
    const tag = result.status === 'pass' ? 'PASS' : result.status === 'fail' ? 'FAIL' : 'SKIP';
    console.log(`${tag} ${result.id} (${shortCharacter(result.character)}, ${result.mode})`);
    for (const message of result.messages) console.log(`     ${message}`);
  }
  if (results.length === 0) {
    console.error('no case matched');
    process.exitCode = 1;
    return;
  }
  const date = new Date().toISOString().slice(0, 10);
  const report = { provider: args.name, date, results };
  mkdirSync(REPORTS_DIR, { recursive: true });
  const file = join(REPORTS_DIR, `${date}-${args.name}`);
  writeFileSync(`${file}.md`, renderReport(report));
  writeFileSync(`${file}.json`, `${JSON.stringify(report, null, 2)}\n`);
  const failed = results.filter((r) => r.status === 'fail').length;
  console.log(`\n${String(results.length - failed)}/${String(results.length)} ok → ${file}.md`);
  if (failed > 0) process.exitCode = 1;
});
