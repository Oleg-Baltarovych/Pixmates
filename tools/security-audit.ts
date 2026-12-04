// `pnpm security` (rules/security.md; M2-02 + its security review): fails on a high/critical advisory in anything that
// ships — production dependencies, the renderer-bundled devDependencies and the Electron runtime (tools/lib/audit.ts).
// Two fixed commands (`pnpm audit --json`, `pnpm ls --depth Infinity --json`; nothing interpolated), each with a
// timeout and an output cap. Dev-only advisories stay with CI's non-blocking full audit.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseAuditReport,
  parseDependencyTree,
  parsePackageJson,
  shippedFindings,
  shippedModules,
  shippedRoots,
} from './lib/audit.ts';
import { parseCli, runCli, wantsHelp } from './lib/cli.ts';

const USAGE = `Usage: pnpm security

Audits the production dependencies, the renderer-bundled devDependencies (pixi.js, react, react-dom, zustand, fonts) and the
Electron runtime with pnpm audit; exits 1 on any high or critical advisory that ships (an audit path from a shipped
root, or the module@version in the shipped dependency tree from pnpm ls).`;

const TIMEOUT_MS = 120_000;
/** Largest output read from either command, bytes. */
const MAX_OUTPUT = 32 * 1024 * 1024;

/** The commands, fixed strings with no arguments from anywhere: the only things this script runs. */
const AUDIT = 'pnpm audit --json';
const TREE = 'pnpm ls --depth Infinity --json';

/** Runs one fixed command through the platform shell (Windows resolves pnpm.cmd only that way); its stdout as JSON. */
function runJson(command: typeof AUDIT | typeof TREE, cwd: string): unknown {
  const run = spawnSync(command, { cwd, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, shell: true });
  if (run.error) throw run.error;
  return JSON.parse(run.stdout);
}

await runCli(USAGE, () => {
  if (wantsHelp(parseCli({ usage: USAGE, options: {} }, process.argv.slice(2)))) {
    console.log(USAGE);
    return;
  }
  const root = join(import.meta.dirname, '..');
  const pkg = parsePackageJson(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
  const roots = shippedRoots(pkg);
  // pnpm audit exits 1 when it finds any advisory (dev ones included), so the exit code is not the verdict: the report is.
  const report = parseAuditReport(runJson(AUDIT, root));
  const modules = shippedModules(parseDependencyTree(runJson(TREE, root)), roots);
  const findings = shippedFindings(report, roots, modules);
  if (findings.length === 0) {
    console.log(`security: no high/critical advisories in shipped dependencies (${String(modules.size)} packages)`);
    return;
  }
  for (const f of findings)
    console.error(`security: ${f.severity} ${f.module} — ${f.title} (${f.url})\n  via ${f.via}`);
  process.exitCode = 1;
});
