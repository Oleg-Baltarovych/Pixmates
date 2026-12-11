// The production perf switch `--perf-dev-companion` (M4-01, M4-23) is honoured only with a temp profile
// (a `--user-data-dir` other than the default profile, `app/argv.ts` `isTempProfile`; `pnpm perf` always passes one):
// on the real profile it would open a loopback listener and call it (rules/security.md). Pure, like `ai-host/perf-switch.ts`. `--perf-dev-ci-repo=<path>` (M4-23, `pnpm perf --dev
// --ci-repo=`) adds the git/CI watcher on that folder; it counts only with the switch itself.

/** Logged once when the switch is given without `--user-data-dir` (fixed text, nothing from argv). */
export const PERF_DEV_IGNORED = '[companion] perf switch ignored: no temp profile';

/**
 * The fixed lines `perf-companion.ts` logs; `pnpm perf --dev` marks its phases on the first three and fails the run on
 * the `failed` ones (`tools/lib/perf-args.ts`).
 */
export const PERF_DEV_LOG = {
  listening: '[companion] perf: listening',
  burst: '[companion] perf: hook burst done',
  mcp: '[companion] perf: first MCP call done',
  ciWatching: '[companion] perf: CI watching',
  listenFailed: '[companion] perf: listen failed',
  burstFailed: '[companion] perf: hook burst failed',
  mcpFailed: '[companion] perf: first MCP call failed',
  ciFailed: '[companion] perf: CI watch failed',
} as const;

const CI_REPO_FLAG = '--perf-dev-ci-repo=';

/** `run` = the exact switch (no value) with a temp profile; `ignored` = the switch without one. */
export function perfDevSwitch(argv: readonly string[], tempProfile: boolean): 'run' | 'ignored' | 'off' {
  if (!argv.includes('--perf-dev-companion')) return 'off';
  return tempProfile ? 'run' : 'ignored';
}

/**
 * The folder of `--perf-dev-ci-repo=<path>`: given exactly once with a value, else undefined (the CI watcher stays
 * off). The path itself is checked by the repo pick (`GitCi.pickRepo`), like a folder from the settings dialog.
 */
export function perfDevCiRepo(argv: readonly string[]): string | undefined {
  const given = argv.filter((a) => a.startsWith(CI_REPO_FLAG));
  const value = given.length === 1 ? given[0]?.slice(CI_REPO_FLAG.length) : undefined;
  return value === undefined || value === '' ? undefined : value;
}
