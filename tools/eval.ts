// `pnpm eval` (SPEC §6.7, plan M2-25): runs `evals/cases/*.yaml` through the app's own chat pipeline — main's turn
// planning and prompt assembly, the AI worker's turn runner, the tool host and the call guard (`tools/lib/eval-run.ts`)
// — on the scripted mock model (default, offline, deterministic) or, with `--live`, a live provider. Writes
// `reports/evals/<UTC date>-<provider>[-<filter>].md` + `.json` (`tools/lib/eval-suite.ts` `runEval`). Exit 1 when a
// case fails, a case file is invalid, no case matched or the live spend cap stopped the run; 2 on a usage error. Live
// runs cost money or need a local model: owner approval only (`/prompt-eval`).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// As in the worker entry: string model ids are refused (no Vercel gateway), SDK warnings are off.
import '../src/main/ai/install-guard.ts';
import { runCli } from './lib/cli.ts';
import { EVAL_USAGE } from './lib/eval-args.ts';
import { runEval } from './lib/eval-suite.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

await runCli(EVAL_USAGE, async () => {
  const { exitCode } = await runEval(process.argv.slice(2), process.env, {
    casesDir: join(ROOT, 'evals', 'cases'),
    reportsDir: join(ROOT, 'reports', 'evals'),
    date: new Date().toISOString().slice(0, 10),
    log: (line) => {
      console.log(line);
    },
  });
  process.exitCode = exitCode;
});
