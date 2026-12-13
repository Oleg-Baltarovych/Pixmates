// The first-run welcome in main (plan M-DIST First-run experience (a), (d), (f); MD-07; criteria 7, 8). Main asks the
// core for it (`app{op: 'first-run'}`) at startup while the profile was never welcomed (settings v4 `welcomed`), and
// writes `welcomed: true` on the core's `PersistWelcomed` (the core is done with it: told or dropped because the user
// opened the chat first. A quit before either asks again next launch. Never under `pnpm perf` (`--perf-seed` on a temp
// profile, like the other perf switches): the bubble would live past the warm-up and skew the numbers. Pure.
import { perfSeedArg } from './argv.ts';

/** `ask` = send `app{op: 'first-run'}`; `welcomed` = done for this profile; `perf` = suppressed for a perf run. */
export type FirstRunWelcome = 'ask' | 'welcomed' | 'perf';

export function firstRunWelcome(input: {
  readonly welcomed: boolean;
  readonly argv: readonly string[];
  /** `isTempProfile` (`app/argv.ts`). */
  readonly tempProfile: boolean;
}): FirstRunWelcome {
  if (input.welcomed) return 'welcomed';
  if (input.tempProfile && perfSeedArg(input.argv) !== undefined) return 'perf';
  return 'ask';
}

/** `persist` on the first call only, and never for a profile already welcomed (one settings write per profile). */
export function welcomedOnce(welcomed: boolean, persist: () => void): () => void {
  let done = welcomed;
  return () => {
    if (done) return;
    done = true;
    persist();
  };
}
