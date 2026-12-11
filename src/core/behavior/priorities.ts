// Interrupt priorities (SPEC §4.1, plan M1-04). Pure decisions; the engine (M1-14) applies them; the dedup queue
// lives in `throttle.ts`. Rule: an event preempts the current state only with a higher priority; otherwise it waits
// (equal → queue, and SPEC's menu row: cursor reactions wait while the menu is open); `hidden` and `sleep` drop
// cursor reactions (waking is a transition: `core/sleep.ts`); drag beats everything.
// `defer` means two things: a reaction goes to the dedup queue; a non-reaction (hidden, switch, sleep, menu,
// activity) is not stored — the engine re-derives it from world / idle / power state when the current timed state
// ends (M1-14).
import { PRIORITY } from '../../content/behavior.ts';
import { DEV_REACTIONS, type DevReactionKey } from '../../content/dev.ts';
import type { Behavior, CursorReaction, FixedRow, Interrupt, ThrottleState } from '../types.ts';

type Pending = ThrottleState['pending'];

/** Rows whose state ignores cursor reactions outright instead of queueing them. */
const DROPS_CURSOR: ReadonlySet<Interrupt> = new Set(['hidden', 'sleep']);

const isDevReaction = (reaction: CursorReaction | DevReactionKey): reaction is DevReactionKey =>
  Object.hasOwn(DEV_REACTIONS, reaction);

/** The table row a reaction runs at: a cursor gesture's, or `dev` (its priority is its `DEV_REACTIONS` row's). */
const reactionRow = (reaction: CursorReaction | DevReactionKey): Interrupt =>
  isDevReaction(reaction) ? 'dev' : 'cursor';

/** The table row a state other than a reaction runs at. A fling's fall and landing belong to the drag row (SPEC §4.1, 100). */
function stateRow(behavior: Exclude<Behavior, { kind: 'react' }>): FixedRow {
  switch (behavior.kind) {
    case 'idle':
    case 'sit_edge':
    case 'activity':
    case 'turn':
    case 'walk':
      return 'activity';
    case 'drag':
    case 'fall':
    case 'land':
      return 'drag';
    case 'sleep':
      return 'sleep';
    case 'menu':
      return 'menu';
    case 'chat':
      return 'chat';
    case 'switch_out':
    case 'switch_in':
      return 'switch';
    case 'hidden':
      return 'hidden';
  }
}

/** The table row the current state runs at. */
export const rowOf = (behavior: Behavior): Interrupt =>
  behavior.kind === 'react' ? reactionRow(behavior.reaction) : stateRow(behavior);

/** The current state's priority: its row's, or a dev reaction's own `DEV_REACTIONS` row's. */
export function priorityOf(behavior: Behavior): number {
  if (behavior.kind !== 'react') return PRIORITY[stateRow(behavior)];
  const { reaction } = behavior;
  return isDevReaction(reaction) ? DEV_REACTIONS[reaction].priority : PRIORITY.cursor;
}

/**
 * `preempt` = enter it now; `drop` = forget it; `defer` = it waits: a reaction goes to the dedup queue, a
 * non-reaction (hidden, switch, sleep, menu, activity) is re-derived from world / idle / power state when the current
 * timed state ends.
 */
export type Verdict = 'preempt' | 'defer' | 'drop';

export function arbitrate(current: Behavior, incoming: FixedRow): Verdict {
  // Drag beats everything (rules/core.md), so a falling character can be caught (fall shares the drag row).
  if (incoming === 'drag') return 'preempt';
  if (incoming === 'cursor' && DROPS_CURSOR.has(rowOf(current))) return 'drop';
  return arbitrateAt(current, PRIORITY[incoming]);
}

/**
 * A reaction at `priority` (a dev row, M4-03) against the current state: `preempt` only above it, else `defer` (never
 * `drop`: what a dev reaction drops — hidden, away, a sleeper it must not wake — `core/dev/reactions.ts` decides first).
 */
export const arbitrateAt = (current: Behavior, priority: number): Exclude<Verdict, 'drop'> =>
  priority > priorityOf(current) ? 'preempt' : 'defer';

/** The queue once `next` has been entered: `hidden` drops every waiting reaction (SPEC §4.1). */
export const queueAfterEnter = (next: Behavior, pending: Pending): Pending => (next.kind === 'hidden' ? {} : pending);
