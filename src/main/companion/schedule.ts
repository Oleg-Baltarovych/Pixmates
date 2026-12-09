// The one-timer seam of the companion's services (`git-ci.ts` poll timer, `settings-ipc.ts` trailing push): tests pass
// a fake; main uses `timerSchedule`.

/** One timer: `run` after `ms`; the returned function cancels it. */
export type Schedule = (run: () => void, ms: number) => () => void;

export const timerSchedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => {
    clearTimeout(timer);
  };
};
