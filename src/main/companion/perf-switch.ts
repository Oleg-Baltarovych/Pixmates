// The production perf switch `--perf-dev-companion` (M4-01, M4-23) is honoured only with a temp profile
// (`--user-data-dir`, which `pnpm perf` always passes): on the real profile it would open a loopback listener and call
// it (rules/security.md). Pure, like `ai-host/perf-switch.ts`.

/** Logged once when the switch is given without `--user-data-dir` (fixed text, nothing from argv). */
export const PERF_DEV_IGNORED = '[companion] perf switch ignored: no --user-data-dir';

/** `run` = the exact switch (no value) with a temp profile; `ignored` = the switch without one. */
export function perfDevSwitch(argv: readonly string[], tempProfile: boolean): 'run' | 'ignored' | 'off' {
  if (!argv.includes('--perf-dev-companion')) return 'off';
  return tempProfile ? 'run' : 'ignored';
}
