// `pnpm security` (rules/security.md; M2-02): fails on a high/critical advisory in anything that ships — production
// dependencies and the renderer-bundled devDependencies (tools/lib/audit.ts). One fixed command (`pnpm audit --json`,
// nothing interpolated, with a timeout). Dev-only advisories stay with CI's non-blocking full audit.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAuditReport, shippedFindings, shippedRoots } from './lib/audit.ts';
import { parseCli, runCli, wantsHelp } from './lib/cli.ts';

const USAGE = `Usage: pnpm security

Audits the production dependencies and the renderer-bundled devDependencies (pixi.js, react, react-dom, fonts) with
pnpm audit; exits 1 on any high or critical advisory reachable from them.`;

const TIMEOUT_MS = 120_000;
/** Largest `pnpm audit --json` output read, bytes. */
const MAX_OUTPUT = 32 * 1024 * 1024;

await runCli(USAGE, () => {
  if (wantsHelp(parseCli({ usage: USAGE, options: {} }, process.argv.slice(2)))) {
    console.log(USAGE);
    return;
  }
  const root = join(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  // pnpm exits 1 when it finds any advisory (dev ones included), so the exit code is not the verdict: the report is.
  // One fixed command string through the platform shell (Windows resolves pnpm.cmd only that way); no arguments.
  const run = spawnSync('pnpm audit --json', {
    cwd: root,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT,
    shell: true,
  });
  if (run.error) throw run.error;
  const findings = shippedFindings(parseAuditReport(JSON.parse(run.stdout)), shippedRoots(pkg));
  if (findings.length === 0) {
    console.log('security: no high/critical advisories in shipped dependencies');
    return;
  }
  for (const f of findings)
    console.error(`security: ${f.severity} ${f.module} — ${f.title} (${f.url})\n  via ${f.path}`);
  process.exitCode = 1;
});
