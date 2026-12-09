// The two production AI perf switches (`--perf-ai-load` M2-02/M2-20, `--perf-ai-unload` M2-28) are honoured only with a
// temp profile (a `--user-data-dir` other than the default profile, `app/argv.ts` `isTempProfile`; `pnpm perf` always
// passes one): on the real profile they would open the bubble,
// load the worker and (unload check) close the user's bubble on a timer (rules/security.md). Pure.
import { perfAiUnloadArg } from './perf-unload.ts';
import { perfAiLoadArg } from './worker-process.ts';

/** Logged once when a perf switch is given without `--user-data-dir` (fixed text, nothing from argv). */
export const PERF_SWITCH_IGNORED = '[ai] perf switch ignored: no temp profile';

/**
 * Which AI perf run this launch is: `load` wins over `unload` (two different AI states); `ignored` = a switch was
 * given, but no temp profile is in use.
 */
export function perfAiSwitch(argv: readonly string[], tempProfile: boolean): 'off' | 'load' | 'unload' | 'ignored' {
  const load = perfAiLoadArg(argv);
  const unload = perfAiUnloadArg(argv);
  if (!load && !unload) return 'off';
  if (!tempProfile) return 'ignored';
  return load ? 'load' : 'unload';
}
