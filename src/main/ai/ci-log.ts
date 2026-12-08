// The CI failure as prompt text (SPEC §7 «Чому червоний?», ADR 019 §4, plan M4-15): one `ci-log` data block, used by
// the `explain-ci` attachment (`prompt.ts`) and by `get_ci_failure` (`ai-host/tools.ts`). Names and their labels come
// first, then the failed steps' log tail; the block always fits its cap uncut (`CLIPBOARD_MAX`, the attachment block
// `DAILY_BUDGET_MIN` counts): when escaping (`&` → `&amp;`, `<` → `&lt;`) or NFKC makes the body longer than the cap,
// the OLDEST log lines are dropped (the tail end, where the error usually is, stays), never the block's own cut at its
// end. Pure and Electron-free; every string here is untrusted and only ever leaves inside the block.
import { dataBlockCap, dataBlockOf, escapedLength } from './untrusted.ts';

/** What the CI watcher read of a red run (`companion/git-ci.ts` `CiFailure` fits); every string is untrusted. */
export interface CiFailureText {
  readonly workflow: string | null;
  readonly job: string | null;
  readonly step: string | null;
  /** The failed steps' log tail (≤ `CI_LOG_TAIL_MAX`, cleaned by the watcher); '' when it could not be read. */
  readonly log: string;
}

/** Shown for a name the watcher could not read. */
const UNKNOWN = '(unknown)';

/** The labels (≤ `CI_ATTACHMENT_LABELS_MAX` with the line breaks; a content test counts them). */
export const CI_LOG_LABELS = {
  workflow: 'workflow: ',
  job: 'job: ',
  step: 'step: ',
  log: 'log tail of the failed steps:',
  none: '(no log could be read)',
} as const;

/** The names with their labels and the log label (the log follows on the next line). */
const headerOf = (failure: CiFailureText): string =>
  [
    `${CI_LOG_LABELS.workflow}${failure.workflow ?? UNKNOWN}`,
    `${CI_LOG_LABELS.job}${failure.job ?? UNKNOWN}`,
    `${CI_LOG_LABELS.step}${failure.step ?? UNKNOWN}`,
    CI_LOG_LABELS.log,
  ].join('\n');

const textOf = (failure: CiFailureText, log: string): string =>
  `${headerOf(failure)}\n${log === '' ? CI_LOG_LABELS.none : log}`;

/**
 * The longest tail of `log` whose escaped length fits `budget`: whole lines from the end; when even the last line is
 * over, that line's own last characters (whole code points).
 */
function tailFitting(log: string, budget: number): string {
  if (escapedLength(log) <= budget) return log;
  const lines = log.split('\n');
  let used = 0;
  let kept = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = escapedLength(lines[i] ?? '') + (kept > 0 ? 1 : 0);
    if (used + cost > budget) break;
    used += cost;
    kept += 1;
  }
  if (kept > 0) return lines.slice(lines.length - kept).join('\n');
  const chars = Array.from(lines.at(-1) ?? '');
  let start = chars.length;
  used = 0;
  while (start > 0) {
    const cost = escapedLength(chars[start - 1] ?? '');
    if (used + cost > budget) break;
    used += cost;
    start -= 1;
  }
  return chars.slice(start).join('');
}

/** The failure as one uncut `ci-log` data block (see the header). */
export function ciLogBlock(failure: CiFailureText): string {
  const budget = dataBlockCap('ci-log') - escapedLength(headerOf(failure)) - 1;
  let log = tailFitting(failure.log, Math.max(0, budget));
  // The per-line sum is exact for this cleaning (nothing in it spans a line break); should a block still come out cut,
  // its oldest line (or character) goes, so this ends.
  for (;;) {
    const { block, truncated } = dataBlockOf('ci-log', textOf(failure, log));
    if (!truncated || log === '') return block;
    const newline = log.indexOf('\n');
    log = newline === -1 ? Array.from(log).slice(1).join('') : log.slice(newline + 1);
  }
}
