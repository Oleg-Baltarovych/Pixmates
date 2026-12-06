// Dev reactions (plan M4 Design → Core, M4-03; SPEC §4.1 rows 90 / 65 and the D-50 exceptions). The engine routes the
// `dev` event here. A signal first updates the facts it carries — the session slot (seen time, helper count; pruned
// after `DEV_SLOT_TTL_MS`, at most `DEV_SLOTS_MAX`) and the CI memory — whatever is on stage. Then its
// `DEV_REACTIONS` row decides whether it shows: helpers react on 0 → 1 (stop on 1 → 0), CI red once per run and
// green only after a red, each row cooled down per session slot or globally (Q2). Hidden or away (lock / suspend)
// drops it. With a chat open only the row's mark shows and the body stays in the chat (Q3). Otherwise it runs at its
// row's priority: it preempts a lower state (user-idle sleep included: it wakes for the reaction and sleeps again
// after), or waits in the dedup queue (one per row, the newest wins) like a cursor reaction.
// Seams: M4-04 adds the `Notice` effect (the row's `line` moment, gated by the line gap / quiet hours / hidden) and
// the `DEV_MOOD` deltas where `onDev` decides; M4-05's `ciStep` emits the `ci` signals (its `WatchedRunId` narrows
// `RunId`).
import { NEUTRAL } from '../../content/ai-actions.ts';
import { PENDING_MAX_AGE_MS, PRIORITY } from '../../content/behavior.ts';
import {
  DEV_REACTIONS,
  DEV_SLOT_TTL_MS,
  DEV_SLOTS_MAX,
  type DevReaction,
  type DevSignalKey,
} from '../../content/dev.ts';
import { arbitrateAt } from '../behavior/priorities.ts';
import type { QueueLimits } from '../behavior/throttle.ts';
import { dequeueReady, enqueue } from '../behavior/throttle.ts';
import { runsAt } from '../clock.ts';
import { restUntilOf, resumeOf } from '../cursor.ts';
import { NOTHING } from '../state.ts';
import { travelX } from '../travel.ts';
import type {
  AnimName,
  CiMemory,
  CoreState,
  CursorReaction,
  DevSlot,
  DevState,
  Effect,
  QueuedDev,
  StepResult,
} from '../types.ts';
import { devKeyOf, type DevSignal, type SlotId } from './signals.ts';

const rowOf = (signal: DevSignal): DevReaction => DEV_REACTIONS[devKeyOf(signal)];

// --- facts ----------------------------------------------------------------------------------------------------------

interface Recorded {
  readonly dev: DevState;
  /** Whether the signal is news worth a reaction (helper edges, CI dedup); cooldowns are checked after. */
  readonly news: boolean;
}

/**
 * The slots after an agent signal: the ones unseen for `DEV_SLOT_TTL_MS` (or stamped after `now`, clock stepped back)
 * pruned; `session-end` forgets its slot; any other kind touches it (created on first sight) and moves it to the back,
 * the least recently seen dropping out past `DEV_SLOTS_MAX`. Helpers count up and down, never below 0.
 */
function recordAgent(dev: DevState, signal: Extract<DevSignal, { source: 'agent' }>, now: number): Recorded {
  const live = dev.slots.filter((slot) => runsAt(now, slot.seenAt, DEV_SLOT_TTL_MS));
  const others = live.filter((slot) => slot.id !== signal.slot);
  if (signal.kind === 'session-end') return { dev: { ...dev, slots: others }, news: true };
  const known = live.find((slot) => slot.id === signal.slot);
  const before = known?.helpers ?? 0;
  const helpers =
    signal.kind === 'helpers-start' ? before + 1 : signal.kind === 'helpers-stop' ? Math.max(0, before - 1) : before;
  const news = signal.kind === 'helpers-start' ? before === 0 : signal.kind === 'helpers-stop' ? before === 1 : true;
  const slot: DevSlot = { id: signal.slot, seenAt: now, helpers, firedAt: known?.firedAt ?? {} };
  return { dev: { ...dev, slots: [...others, slot].slice(-DEV_SLOTS_MAX) }, news };
}

/** The last red already reacted to: the outstanding one, or the one remembered after a green. */
const lastRedOf = (ci: CiMemory): number | null => (ci.kind === 'red' ? ci.runId : ci.lastRedRun);

/**
 * The CI memory after a CI signal (a red marks its run outstanding, a green clears it), and whether the row's dedup
 * lets it react, judged on the memory before: `run` = not the red already reacted to; `after-red` = a red outstanding.
 */
function recordCi(dev: DevState, signal: Extract<DevSignal, { source: 'ci' }>, dedup: DevReaction['dedup']): Recorded {
  const { ci } = dev;
  const news = dedup === 'run' ? lastRedOf(ci) !== signal.runId : dedup === 'after-red' ? ci.kind === 'red' : true;
  switch (signal.kind) {
    case 'red':
      return { dev: { ...dev, ci: { kind: 'red', runId: signal.runId } }, news };
    case 'green':
      return { dev: { ...dev, ci: { kind: 'quiet', lastRedRun: lastRedOf(ci) } }, news };
    case 'running':
      return { dev, news };
  }
}

function record(dev: DevState, signal: DevSignal, now: number): Recorded {
  switch (signal.source) {
    case 'agent':
      return recordAgent(dev, signal, now);
    case 'ci':
      return recordCi(dev, signal, rowOf(signal).dedup);
    case 'handoff':
    case 'mcp':
      return { dev, news: true };
  }
}

// --- cooldowns ------------------------------------------------------------------------------------------------------

/** The session slot a row cools down in: an agent signal's, when its row is `scope: 'slot'`; else null (global). */
const slotScope = (signal: DevSignal): SlotId | null =>
  signal.source === 'agent' && rowOf(signal).scope === 'slot' ? signal.slot : null;

/**
 * When the signal's row last fired in its scope. A slot that is gone (ended, pruned, evicted) has no memory: its
 * reaction counts as never fired.
 */
function lastFire(dev: DevState, signal: DevSignal): number | undefined {
  const key = devKeyOf(signal);
  const slot = slotScope(signal);
  if (slot === null) return dev.firedAt[key];
  return dev.slots.find((s) => s.id === slot)?.firedAt[key];
}

/** Has the row cooled down at `now`? A fire stamped after `now` (clock stepped back) counts as cooled (`runsAt`). */
function cooled(dev: DevState, signal: DevSignal, now: number): boolean {
  const last = lastFire(dev, signal);
  return last === undefined || !runsAt(now, last, rowOf(signal).cooldownMs);
}

/** Stamps the row's fire in its scope (a slot that is gone keeps nothing). */
function fire(dev: DevState, signal: DevSignal, now: number): DevState {
  const key: DevSignalKey = devKeyOf(signal);
  const slot = slotScope(signal);
  if (slot === null) return { ...dev, firedAt: { ...dev.firedAt, [key]: now } };
  return {
    ...dev,
    slots: dev.slots.map((s) => (s.id === slot ? { ...s, firedAt: { ...s.firedAt, [key]: now } } : s)),
  };
}

// --- showing --------------------------------------------------------------------------------------------------------

/**
 * The anim a reaction plays: its row's, or for a row without one (MCP `emote`) the signal's emotion (`neutral` = the
 * base idle); one the pack lacks falls back to the base idle, so an imported pack never breaks.
 */
function animOf(state: CoreState, signal: DevSignal, row: DevReaction): AnimName {
  const emotion =
    signal.source === 'mcp' && signal.kind === 'emote' && signal.emotion !== NEUTRAL ? signal.emotion : null;
  const wanted = row.anim ?? emotion;
  return wanted !== null && state.character.anims.includes(wanted) ? wanted : state.character.idle;
}

/**
 * Enters the reaction without asking (the caller arbitrated and checked the cooldown): stops a walk at its live stride
 * x, shows the anim front-facing with the row's mark for `holdMs`, stamps the fire, wakes the core at the end; the
 * interrupted rest resumes after it as after a cursor reaction (a sleeper resumes idle, then `settle` puts it back to
 * sleep while the user is still idle).
 */
export function enterDevReaction(state: CoreState, signal: DevSignal, now: number): StepResult {
  const row = rowOf(signal);
  const anim = animOf(state, signal, row);
  const until = now + row.holdMs;
  const x = travelX(state, now);
  const { y } = state.pos;
  const effects: Effect[] = [{ type: 'Show', anim, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } }];
  if (row.mark !== null) effects.push({ type: 'Fx', mark: row.mark, untilMs: until });
  return {
    state: {
      ...state,
      pos: { ...state.pos, x },
      behavior: {
        kind: 'react',
        reaction: devKeyOf(signal),
        anim,
        resume: resumeOf(state.behavior, state.character.idle),
        restUntil: restUntilOf(state),
        since: now,
        until,
      },
      dev: fire(state.dev, signal, now),
      wakeAt: until,
    },
    effects,
  };
}

/** Chat open (Q3): the row's mark over the chat body for `holdMs`, counted as the fire; no mark = nothing to show. */
function markOnly(state: CoreState, signal: DevSignal, now: number): StepResult {
  const { mark, holdMs } = rowOf(signal);
  if (mark === null) return { state, effects: NOTHING };
  return {
    state: { ...state, dev: fire(state.dev, signal, now) },
    effects: [{ type: 'Fx', mark, untilMs: now + holdMs }],
  };
}

/** Queued behind an equal or higher state: one entry per row, the newest replacing an older one (moved to the back). */
function enqueueDev(dev: DevState, signal: DevSignal, now: number): DevState {
  const key = devKeyOf(signal);
  const others = dev.pending.filter((entry) => devKeyOf(entry.signal) !== key);
  return { ...dev, pending: [...others, { signal, queuedAt: now }] };
}

/** Nothing reaches the stage while it is hidden (shown or not yet) or the user is away (lock / suspend). */
const silenced = ({ presence, behavior }: CoreState): boolean =>
  !presence.shown || behavior.kind === 'hidden' || presence.away !== null;

/** A `dev` event (plan M4 Design → Core): record its facts, then react, show the mark only, queue or drop it. */
export function onDev(state: CoreState, signal: DevSignal, now: number): StepResult {
  const recorded = record(state.dev, signal, now);
  const noted: CoreState = { ...state, dev: recorded.dev };
  if (!recorded.news || silenced(noted) || !cooled(noted.dev, signal, now)) return { state: noted, effects: NOTHING };
  if (noted.chat !== null) return markOnly(noted, signal, now);
  switch (arbitrateAt(noted.behavior, rowOf(signal).priority)) {
    case 'preempt':
      return enterDevReaction(noted, signal, now);
    case 'defer':
    case 'drop':
      return { state: { ...noted, dev: enqueueDev(noted.dev, signal, now) }, effects: NOTHING };
  }
}

// --- the queue ------------------------------------------------------------------------------------------------------

/** Queued at or before `now` and at most `PENDING_MAX_AGE_MS` ago (one stamped after `now` has an unknown age: stale). */
const fresh = (entry: QueuedDev, now: number): boolean =>
  now >= entry.queuedAt && now - entry.queuedAt <= PENDING_MAX_AGE_MS;

/** The next reaction to run from the dedup queues, cursor or dev. */
export type NextReaction =
  { readonly kind: 'cursor'; readonly reaction: CursorReaction } | { readonly kind: 'dev'; readonly signal: DevSignal };

export interface Dequeued {
  readonly next: NextReaction | null;
  /** The state with `next` taken and every stale or still-cooling entry passed over dropped. */
  readonly state: CoreState;
}

/**
 * Takes the next reaction from both queues: the cursor queue's (`dequeueReady`: oldest fresh, cooldown re-checked)
 * against the dev queue's best (fresh, cooled down; highest row priority, oldest first). The higher priority runs
 * first (a tie goes to the older); the other stays queued where it was.
 */
export function dequeueReaction(state: CoreState, now: number, limits: QueueLimits): Dequeued {
  const cursor = dequeueReady(state.throttle, now, limits);
  const ready = state.dev.pending.filter((entry) => fresh(entry, now) && cooled(state.dev, entry.signal, now));
  const best = ready.reduce<QueuedDev | null>(
    (top, entry) => (top === null || rowOf(entry.signal).priority > rowOf(top.signal).priority ? entry : top),
    null,
  );
  const devFirst =
    best !== null &&
    (cursor.next === null ||
      rowOf(best.signal).priority > PRIORITY.cursor ||
      (rowOf(best.signal).priority === PRIORITY.cursor && best.queuedAt <= cursor.next.queuedAt));
  if (!devFirst) {
    return {
      next: cursor.next === null ? null : { kind: 'cursor', reaction: cursor.next.reaction },
      state: { ...state, throttle: cursor.throttle, dev: { ...state.dev, pending: ready } },
    };
  }
  // The cursor entry `dequeueReady` took stays queued, at its own time.
  const pending =
    cursor.next === null
      ? cursor.throttle.pending
      : enqueue(cursor.throttle.pending, cursor.next.reaction, cursor.next.queuedAt);
  return {
    next: { kind: 'dev', signal: best.signal },
    state: {
      ...state,
      throttle: { ...cursor.throttle, pending },
      dev: { ...state.dev, pending: ready.filter((entry) => entry !== best) },
    },
  };
}
