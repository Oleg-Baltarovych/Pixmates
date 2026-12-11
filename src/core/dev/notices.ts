// Dev notices (plan M4 Design → Core, M4-04; SPEC §4.1 anti-spam, §7 notices, Q9): which `Notice` a dev signal asks
// main for, and whether it may be told now. The caller (`onDev`) has already dropped every signal that is hidden,
// away or keeps a sleeper asleep: nothing is told then. Two classes:
// - character lines (a row's `line` moment, CI red, handoff taken) are unsolicited speech: only when the reaction is
//   news and cooled down, outside quiet hours and the global line gap (`THROTTLE`; a `gapExempt` row skips the gap,
//   D-51), and they stamp the gap;
// - agent words (MCP `say` → `quote`, `notify`) are rate-limited by main (`MCP_SAY_RATE`, `MCP_RATE`): quiet hours
//   only, whatever the body's cooldown, and they never stamp the line gap.
// A notice the rules block is dropped, never queued or retried. Main fills the text (M4-17).
import { THROTTLE } from '../../content/behavior.ts';
import { DEV_REACTIONS } from '../../content/dev.ts';
import { isQuietHours, lineVerdict, speak } from '../behavior/throttle.ts';
import type { CoreState, Effect, StepResult } from '../types.ts';
import { reactionKeyOf, type ChatterMoment, type DevSignal, type Notice } from './signals.ts';

const lineNotice = (moment: ChatterMoment | null): Notice | null => (moment === null ? null : { kind: 'line', moment });

/**
 * The notice a signal asks for; null when it tells nothing (no row, no line moment, MCP `emote`). Each source reads
 * its own rows, whose `line` literals narrow the moment: only a CI row can carry `ciRed`, only the handoff row
 * `handoffTaken`.
 */
export function noticeOf(signal: DevSignal): Notice | null {
  switch (signal.source) {
    case 'mcp':
      if (signal.kind === 'say') return { kind: 'quote' };
      return signal.kind === 'notify' ? { kind: 'notify', level: signal.level } : null;
    case 'handoff':
      return { kind: 'handoff-taken' };
    case 'ci': {
      const moment = DEV_REACTIONS[`ci.${signal.kind}`].line;
      return moment === 'ciRed' ? { kind: 'ci-red', runId: signal.runId } : lineNotice(moment);
    }
    case 'agent':
      // `helpers-stop` is fact-only (`DEV_FACT_ONLY`): no row.
      return signal.kind === 'helpers-stop' ? null : lineNotice(DEV_REACTIONS[`agent.${signal.kind}`].line);
  }
}

/** The agent's own words, shown with their source; everything else is the character speaking. */
const fromAgent = (notice: Notice): boolean => notice.kind === 'quote' || notice.kind === 'notify';

/** Does the signal's row skip the line gap (D-51)? */
const gapExempt = (signal: DevSignal): boolean => {
  const key = reactionKeyOf(signal);
  return key !== null && DEV_REACTIONS[key].gapExempt;
};

/**
 * Tells the signal's notice when the rules allow it: `fresh` = the reaction is news and cooled down (character lines
 * need it). Returns the state (a character line stamps `lastLineAt`) and the `Notice` effect, or nothing.
 */
export function tell(state: CoreState, signal: DevSignal, fresh: boolean, now: number): StepResult {
  const notice = noticeOf(signal);
  if (notice === null) return { state, effects: [] };
  const { tzOffsetMin } = state.world;
  const effects: Effect[] = [{ type: 'Notice', notice }];
  if (fromAgent(notice)) {
    return isQuietHours(now, tzOffsetMin, THROTTLE.quietHours) ? { state, effects: [] } : { state, effects };
  }
  // An exempt row is judged as if no line came before it: quiet hours only.
  const since = gapExempt(signal) ? null : state.throttle.lastLineAt;
  const verdict = lineVerdict(since, now, { ...THROTTLE, tzOffsetMin });
  if (!fresh || !verdict.ok) return { state, effects: [] };
  return { state: { ...state, throttle: speak(state.throttle, now) }, effects };
}
