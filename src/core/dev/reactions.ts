// Dev reactions (plan M4 Design → Core, M4-03; SPEC §4.1 rows 90 / 65 and the D-50 exceptions). The engine routes the
// `dev` event here. A signal first updates the facts it carries — the session slot (seen time, helper count; pruned
// after `DEV_SLOT_TTL_MS`, at most `DEV_SLOTS_MAX`) and the CI memory — whatever is on stage. Then its
// `DEV_REACTIONS` row decides whether it shows (a fact-only signal, `helpers-stop`, has none): helpers react on 0 → 1,
// CI red once per run, each row cooled down per session slot or globally (Q2), a slot row
// also with a global floor across slots (`globalFloorMs`: rotating session ids, M4-10 review). Hidden or
// away (lock / suspend) drops it, and so does user-idle sleep for a row that does not `wake`. With a chat open only
// the row's mark shows and the body stays in the chat (Q3). Otherwise it runs at its row's priority: it preempts a
// lower state (a sleeper wakes for it and sleeps again after; an open menu's window closes as main sees the core leave
// `menu`), or waits in the dedup queue (one per row, the newest wins) for up to `DEV_PENDING_MAX_AGE_MS`.
// A signal that is not dropped also asks for its `Notice` (`notices.ts`: line gap / quiet hours) on arrival; its mood
// delta (`DEV_MOOD`, `mood.ts`, M4-04) applies when the reaction shows — live, dequeued or as the mark over a chat —
// together with the cooldown stamp, so a reaction queued twice moves mood once. The `ci` signals come only from `ciStep`
// (`ci.ts`, M4-05), which mints their `WatchedRunId` and owns the dedup: red once per run, green only after a red it
// saw — including one at its silent baseline, which this memory never saw, so a green is not gated here. The red
// once-per-run check stays as the backstop. The first agent hook of a slot not live (`impliedStart`, M4-25 finding 7)
// also brings the session greeting, since Claude Code sends no http `SessionStart`.
import { NEUTRAL } from '../../content/ai-actions.ts';
import { PRIORITY } from '../../content/behavior.ts';
import {
  DEV_PENDING_MAX_AGE_MS,
  DEV_REACTIONS,
  DEV_SLOT_TTL_MS,
  DEV_SLOTS_MAX,
  type DevReaction,
  type DevReactionKey,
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
import { moveMood } from './mood.ts';
import { tell } from './notices.ts';
import { reactionKeyOf, type DevSignal, type RunId, type SlotId } from './signals.ts';

/** A signal with a reaction row, and that row's key. */
export interface Reacting {
  readonly signal: DevSignal;
  readonly key: DevReactionKey;
}

function reactingOf(signal: DevSignal): Reacting | null {
  const key = reactionKeyOf(signal);
  return key === null ? null : { signal, key };
}

const rowOf = ({ key }: Reacting): DevReaction => DEV_REACTIONS[key];

// --- facts ----------------------------------------------------------------------------------------------------------

interface Recorded {
  readonly dev: DevState;
  /** Whether the signal is news worth a reaction (helper edges, CI dedup); cooldowns are checked after. */
  readonly news: boolean;
}

/**
 * The slots after an agent signal: the ones unseen for `DEV_SLOT_TTL_MS` (or stamped after `now`, clock stepped back)
 * pruned; `session-end` forgets its slot; any other kind touches it (created on first sight) and moves it to the back,
 * the least recently seen dropping out past `DEV_SLOTS_MAX`. A slot that goes (ended, pruned, evicted) takes its
 * per-slot cooldown memory with it. Helpers count up and down, never below 0; only the 0 → 1 start is news.
 */
/** A slot seen within `DEV_SLOT_TTL_MS` (one stamped after `now`, the clock stepped back, is not). */
const isLive = (slot: DevSlot, now: number): boolean => runsAt(now, slot.seenAt, DEV_SLOT_TTL_MS);

function recordAgent(dev: DevState, signal: Extract<DevSignal, { source: 'agent' }>, now: number): Recorded {
  const live = dev.slots.filter((slot) => isLive(slot, now));
  const others = live.filter((slot) => slot.id !== signal.slot);
  if (signal.kind === 'session-end') return { dev: { ...dev, slots: others }, news: true };
  const known = live.find((slot) => slot.id === signal.slot);
  const before = known?.helpers ?? 0;
  const helpers =
    signal.kind === 'helpers-start' ? before + 1 : signal.kind === 'helpers-stop' ? Math.max(0, before - 1) : before;
  const news = signal.kind === 'helpers-start' ? before === 0 : true;
  const slot: DevSlot = { id: signal.slot, seenAt: now, helpers, firedAt: known?.firedAt ?? {} };
  return { dev: { ...dev, slots: [...others, slot].slice(-DEV_SLOTS_MAX) }, news };
}

/** The last red already reacted to: the outstanding one, or the one remembered after a green. */
const lastRedOf = (ci: CiMemory): RunId | null => (ci.kind === 'red' ? ci.runId : ci.lastRedRun);

/**
 * The CI memory after a CI signal (a red marks its run outstanding, a green clears it), and whether the row's dedup
 * lets it react, judged on the memory before: `run` = not the red already reacted to.
 */
function recordCi(dev: DevState, signal: Extract<DevSignal, { source: 'ci' }>): Recorded {
  const { ci } = dev;
  const { dedup } = DEV_REACTIONS[`ci.${signal.kind}`];
  const news = dedup === 'run' ? lastRedOf(ci) !== signal.runId : true;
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
      return recordCi(dev, signal);
    case 'handoff':
    case 'mcp':
      return { dev, news: true };
  }
}

// --- cooldowns ------------------------------------------------------------------------------------------------------

/** The session slot a row cools down in: an agent signal's, when its row is `scope: 'slot'`; else null (global). */
const slotScope = (reacting: Reacting): SlotId | null =>
  reacting.signal.source === 'agent' && rowOf(reacting).scope === 'slot' ? reacting.signal.slot : null;

/**
 * When the row last fired in its scope. A slot that is gone (ended, pruned, evicted) has no memory: its reaction
 * counts as never fired.
 */
function lastFire(dev: DevState, reacting: Reacting): number | undefined {
  const slot = slotScope(reacting);
  if (slot === null) return dev.firedAt[reacting.key];
  return dev.slots.find((s) => s.id === slot)?.firedAt[reacting.key];
}

/**
 * Has the row cooled down at `now`? In its scope (`cooldownMs`), and a slot row also across every slot
 * (`globalFloorMs`, stamped in the global `firedAt`): a fresh session id per call cannot buy a reaction each. A fire
 * stamped after `now` (clock stepped back) counts as cooled (`runsAt`).
 */
function cooled(dev: DevState, reacting: Reacting, now: number): boolean {
  const row = rowOf(reacting);
  const last = lastFire(dev, reacting);
  if (last !== undefined && runsAt(now, last, row.cooldownMs)) return false;
  if (slotScope(reacting) === null) return true;
  const anySlot = dev.firedAt[reacting.key];
  return anySlot === undefined || !runsAt(now, anySlot, row.globalFloorMs);
}

/** Stamps the row's fire in its scope (a slot that is gone keeps nothing); a slot row also stamps its global floor. */
function fire(dev: DevState, reacting: Reacting, now: number): DevState {
  const { key } = reacting;
  const slot = slotScope(reacting);
  const firedAt = { ...dev.firedAt, [key]: now };
  if (slot === null) return { ...dev, firedAt };
  return {
    ...dev,
    firedAt,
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
 * x, shows the anim front-facing with the row's mark for `holdMs`, stamps the fire and moves mood (`moveMood`), wakes
 * the core at the end; the interrupted rest resumes after it as after a cursor reaction (a sleeper resumes idle, then
 * `settle` puts it back to sleep while the user is still idle).
 */
export function enterDevReaction(state: CoreState, reacting: Reacting, now: number): StepResult {
  const row = rowOf(reacting);
  const anim = animOf(state, reacting.signal, row);
  const until = now + row.holdMs;
  const x = travelX(state, now);
  const { y } = state.pos;
  const effects: Effect[] = [{ type: 'Show', anim, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } }];
  if (row.mark !== null) effects.push({ type: 'Fx', mark: row.mark, untilMs: until });
  const moved = moveMood(state, reacting.signal, now);
  effects.push(...moved.effects);
  return {
    state: {
      ...moved.state,
      pos: { ...state.pos, x },
      behavior: {
        kind: 'react',
        reaction: reacting.key,
        anim,
        resume: resumeOf(state.behavior, state.character.idle),
        restUntil: restUntilOf(state),
        since: now,
        until,
      },
      dev: fire(state.dev, reacting, now),
      wakeAt: until,
    },
    effects,
  };
}

/**
 * Chat open (Q3): the row's mark over the chat body for `holdMs`, counted as the fire and moving mood; no mark =
 * nothing to show, no fire, no mood.
 */
function markOnly(state: CoreState, reacting: Reacting, now: number): StepResult {
  const { mark, holdMs } = rowOf(reacting);
  if (mark === null) return { state, effects: NOTHING };
  const moved = moveMood(state, reacting.signal, now);
  return {
    state: { ...moved.state, dev: fire(state.dev, reacting, now) },
    effects: [{ type: 'Fx', mark, untilMs: now + holdMs }, ...moved.effects],
  };
}

/** Queued behind an equal or higher state: one entry per row, the newest replacing an older one (moved to the back). */
function enqueueDev(dev: DevState, { signal, key }: Reacting, now: number): DevState {
  const others = dev.pending.filter((entry) => reactionKeyOf(entry.signal) !== key);
  return { ...dev, pending: [...others, { signal, queuedAt: now }] };
}

/** Nothing reaches the stage while it is hidden (shown or not yet) or the user is away (lock / suspend). */
const silenced = ({ presence, behavior }: CoreState): boolean =>
  !presence.shown || behavior.kind === 'hidden' || presence.away !== null;

/** A user-idle sleeper (lock / suspend is `silenced` already) stays asleep for a row that does not wake it. */
const keepsSleeping = (state: CoreState, reacting: Reacting): boolean =>
  state.behavior.kind === 'sleep' && !rowOf(reacting).wakes;

/** The body's part of a reaction that is not dropped: react now, the mark only (chat open, Q3), or queue it. */
function show(state: CoreState, reacting: Reacting, now: number): StepResult {
  if (state.chat !== null) return markOnly(state, reacting, now);
  if (arbitrateAt(state.behavior, rowOf(reacting).priority) === 'preempt')
    return enterDevReaction(state, reacting, now);
  return { state: { ...state, dev: enqueueDev(state.dev, reacting, now) }, effects: NOTHING };
}

/** The greeting a first sighting implies, and whether the signal's own reaction outranks it (then plays first). */
interface ImpliedStart {
  readonly start: Reacting;
  readonly after: boolean;
}

/**
 * The session start an agent signal implies (M4-25 finding 7): Claude Code runs no http `SessionStart` hook, so the
 * first sighting of a slot (new, or pruned / evicted / ended before) by any signal but `session-start` itself or
 * `session-end` is the session's start. The greeting is the `agent.session-start` row with its own rules (global
 * cooldown, never wakes a sleeper), so restarts and rotating slots cannot spam it. It comes first, unless the
 * signal's own reaction outranks it (needs-you 90, done / failed 65 over 50; a fact-only signal never does): then the
 * signal plays first and the greeting waits in the dev queue right behind it.
 */
function impliedStart(dev: DevState, signal: DevSignal, now: number): ImpliedStart | null {
  if (signal.source !== 'agent' || signal.kind === 'session-start' || signal.kind === 'session-end') return null;
  const seen = dev.slots.some((slot) => slot.id === signal.slot && isLive(slot, now));
  if (seen) return null;
  const start: Reacting = {
    signal: { source: 'agent', kind: 'session-start', slot: signal.slot },
    key: 'agent.session-start',
  };
  const key = reactionKeyOf(signal);
  return { start, after: key !== null && DEV_REACTIONS[key].priority > rowOf(start).priority };
}

/**
 * A `dev` event (plan M4 Design → Core). A signal that first sights its session slot is handled together with that
 * session's start (`impliedStart`): the greeting, then the signal (queued behind it); or, when the signal outranks
 * it, the signal, then the greeting (queued behind it). A greeting after a signal that woke a user-idle sleeper is
 * dropped: the greeting never wakes one.
 */
export function onDev(state: CoreState, signal: DevSignal, now: number): StepResult {
  const implied = impliedStart(state.dev, signal, now);
  if (implied === null) return onSignal(state, signal, now);
  const greeting = implied.start.signal;
  if (!implied.after) return both(onSignal(state, greeting, now), (greeted) => onSignal(greeted, signal, now));
  const own = onSignal(state, signal, now);
  if (keepsSleeping(state, implied.start)) return own;
  return both(own, (after) => onSignal(after, greeting, now));
}

/** One step's result followed by another taken from its state: the second's state, both effects in order. */
function both(first: StepResult, then: (state: CoreState) => StepResult): StepResult {
  const second = then(first.state);
  return { state: second.state, effects: [...first.effects, ...second.effects] };
}

/**
 * One signal: record its facts, then drop it (no reaction row, silenced, or a sleeper it must not wake) or tell its
 * notice (`notices.ts`: character lines only when fresh, agent words even while the body cools down). A fresh reaction
 * (news, cooled down) then shows — or queues, its mood moving only when it plays; a stale one shows nothing.
 */
function onSignal(state: CoreState, signal: DevSignal, now: number): StepResult {
  const recorded = record(state.dev, signal, now);
  const noted: CoreState = { ...state, dev: recorded.dev };
  const reacting = reactingOf(signal);
  if (reacting === null || silenced(noted) || keepsSleeping(noted, reacting)) return { state: noted, effects: NOTHING };
  const fresh = recorded.news && cooled(noted.dev, reacting, now);
  const told = tell(noted, signal, fresh, now);
  if (!fresh) return told;
  const shown = show(told.state, reacting, now);
  return { state: shown.state, effects: [...told.effects, ...shown.effects] };
}

// --- the queue ------------------------------------------------------------------------------------------------------

/**
 * Queued at or before `now` and at most `DEV_PENDING_MAX_AGE_MS` ago (one stamped after `now` has an unknown age:
 * stale). Longer than the cursor queue's: a needs-you deferred by a drag or a switch still matters after it.
 */
const fresh = (entry: QueuedDev, now: number): boolean =>
  now >= entry.queuedAt && now - entry.queuedAt <= DEV_PENDING_MAX_AGE_MS;

/** A waiting entry worth running now: it has a row, is fresh, and its row has cooled down while it waited. */
interface Ready extends Reacting {
  readonly queuedAt: number;
}

function readyOf(dev: DevState, entry: QueuedDev, now: number): readonly Ready[] {
  const reacting = reactingOf(entry.signal);
  if (reacting === null || !fresh(entry, now) || !cooled(dev, reacting, now)) return [];
  return [{ ...reacting, queuedAt: entry.queuedAt }];
}

/** The next reaction to run from the dedup queues, cursor or dev. */
export type NextReaction =
  { readonly kind: 'cursor'; readonly reaction: CursorReaction } | ({ readonly kind: 'dev' } & Reacting);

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
  const ready = state.dev.pending.flatMap((entry) => readyOf(state.dev, entry, now));
  const best = ready.reduce<Ready | null>(
    (top, entry) => (top === null || rowOf(entry).priority > rowOf(top).priority ? entry : top),
    null,
  );
  const devFirst =
    best !== null &&
    (cursor.next === null ||
      rowOf(best).priority > PRIORITY.cursor ||
      (rowOf(best).priority === PRIORITY.cursor && best.queuedAt <= cursor.next.queuedAt));
  const keep = (taken: Ready | null): QueuedDev[] =>
    ready.filter((entry) => entry !== taken).map(({ signal, queuedAt }) => ({ signal, queuedAt }));
  if (!devFirst) {
    return {
      next: cursor.next === null ? null : { kind: 'cursor', reaction: cursor.next.reaction },
      state: { ...state, throttle: cursor.throttle, dev: { ...state.dev, pending: keep(null) } },
    };
  }
  // The cursor entry `dequeueReady` took stays queued, at its own time.
  const pending =
    cursor.next === null
      ? cursor.throttle.pending
      : enqueue(cursor.throttle.pending, cursor.next.reaction, cursor.next.queuedAt);
  return {
    next: { kind: 'dev', signal: best.signal, key: best.key },
    state: {
      ...state,
      throttle: { ...cursor.throttle, pending },
      dev: { ...state.dev, pending: keep(best) },
    },
  };
}
