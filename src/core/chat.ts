// The `chat` behaviour (SPEC §6.1, plan M2 Design → Core → Engine, M2-07). Pure transitions the engine routes `chat`
// and `turn` events to. While the bubble is open the body attends toward it, thinks while the model works, shows the
// reply's emotion then talks while `say` streams, and plays the reply's action once at the end. Priority 62
// (`content/behavior.ts`): drag preempts it and the chat resumes after the landing (`resumeChat`); hidden and a switch
// preempt and end it (`endChat` → `EndChat`), and so does the user going away (lock / suspend: the chat ends, then it
// sleeps); cursor reactions, the menu, activities and idle sleep wait until it closes.
// Effects: `Show` only (plus `EndChat` when the core ends it). Anims from `content/ai-actions.ts`; a pack without
// one shows its base idle, so an imported pack never breaks.
import {
  AI_ACTION_FALLBACK,
  AI_ACTIONS,
  CHAT_BODY,
  CHAT_EMOTION_HOLD_MS,
  CHAT_EMOTIONS,
  NEUTRAL,
} from '../content/ai-actions.ts';
import type { AiActionId } from '../content/ai-actions.ts';
import { arbitrate } from './behavior/priorities.ts';
import { markPresent, settle } from './sleep.ts';
import { NOTHING } from './state.ts';
import { travelX } from './travel.ts';
import type { AnimName, Behavior, ChatSession, ChatSide, CoreState, Effect, StepResult } from './types.ts';
import type { Facing } from '../shared/pack.ts';

type Chatting = Extract<Behavior, { kind: 'chat' }>;
type Body = ChatSession['phase'];
type EndReason = Extract<Effect, { type: 'EndChat' }>['reason'];

/** A chat emotion other than `NEUTRAL` the pack can show: a beat; anything else (`walk`, `sleep`, …) is none. */
const showsEmotion = (state: CoreState, emotion: string | null): emotion is AnimName =>
  emotion !== null &&
  emotion !== NEUTRAL &&
  (CHAT_EMOTIONS as readonly string[]).includes(emotion) &&
  has(state, emotion);

const BODY: Readonly<Record<Body, AnimName>> = {
  listening: CHAT_BODY.attending,
  thinking: CHAT_BODY.thinking,
  talking: CHAT_BODY.talking,
};

const has = (state: CoreState, anim: AnimName): boolean => state.character.anims.includes(anim);

/** The phase's body anim, or the pack's base idle when the pack lacks it (imported packs). */
const bodyAnim = (state: CoreState, phase: Body): AnimName =>
  has(state, BODY[phase]) ? BODY[phase] : state.character.idle;

const showOf = ({ pos }: CoreState, anim: AnimName, facing: Facing): Effect => ({
  type: 'Show',
  anim,
  facing,
  playback: 'fwd',
  motion: { kind: 'still', x: pos.x, y: pos.y },
});

/** The chat pose as the stage shows it (a re-show after a re-home). */
export const chatShow = (state: CoreState, { anim, facing }: Chatting): Effect => showOf(state, anim, facing);

/**
 * Enters (or changes) the chat pose: `Show` only when the anim or facing differs from what is shown, so a repeated
 * phase never restarts a loop. `until` = the beat's end (emotion, action), null = until the next event.
 */
function pose(
  state: CoreState,
  phase: Chatting['phase'],
  anim: AnimName,
  facing: Facing,
  until: number | null,
  now: number,
): StepResult {
  const { behavior } = state;
  const same = behavior.kind === 'chat' && behavior.anim === anim && behavior.facing === facing;
  const next: CoreState = {
    ...state,
    behavior: { kind: 'chat', phase, anim, facing, since: now, until },
    wakeAt: until,
  };
  return { state: next, effects: same ? NOTHING : [showOf(next, anim, facing)] };
}

/** The session's body, facing the bubble. */
function body(state: CoreState, session: ChatSession, now: number): StepResult {
  return pose(state, session.phase, bodyAnim(state, session.phase), session.side, null, now);
}

/**
 * The open chat's body after a state that preempted it ended (drag → fall → land): the turn's current phase, never a
 * stale emotion beat or action. Stops where it stands (a walk at its live stride, as `menu` does).
 */
export function resumeChat(state: CoreState, now: number): StepResult {
  if (state.chat === null) return { state, effects: NOTHING };
  return body({ ...state, pos: { ...state.pos, x: travelX(state, now) } }, state.chat, now);
}

/** Why the core cannot hold a chat now (hidden or a switch on stage), or null. */
function blockedBy({ behavior }: CoreState): Exclude<EndReason, 'away'> | null {
  switch (behavior.kind) {
    case 'hidden':
      return 'hidden';
    case 'switch_out':
    case 'switch_in':
      return 'switch';
    default:
      return null;
  }
}

/**
 * The bubble opened on `side` (the hotkey, tray or radial item: the user is present). Hidden or a switch on stage
 * refuse it at once (`EndChat`, main closes the bubble). Already open: a new side re-faces the body. Otherwise the
 * session starts; the body attends where the chat preempts (everything below 62, sleep and the menu included, and any
 * reaction: a dev one above 62 keeps only its mark, Q3), or it waits for the drag / fall / landing to end (`resumeChat`).
 */
export function openChat(state: CoreState, side: ChatSide, now: number): StepResult {
  const blocked = blockedBy(state);
  if (blocked !== null) return { state, effects: [{ type: 'EndChat', reason: blocked }] };
  const { chat, behavior } = state;
  if (chat !== null) {
    if (chat.side === side) return { state, effects: NOTHING };
    const moved: CoreState = { ...state, chat: { ...chat, side } };
    if (behavior.kind !== 'chat' || behavior.facing === 'front') return { state: moved, effects: NOTHING };
    return pose(moved, behavior.phase, behavior.anim, side, behavior.until, now);
  }
  const session: ChatSession = { side, phase: 'listening' };
  const present: CoreState = { ...markPresent(state), chat: session };
  // A reaction yields to the chat whatever its row (Q3: an open chat owns the body; its mark plays out).
  if (behavior.kind !== 'react' && arbitrate(behavior, 'chat') !== 'preempt')
    return { state: present, effects: NOTHING };
  return resumeChat(present, now);
}

/** The bubble closed: back to the base idle, due now (settle → queue → pick), as the menu does. */
export function closeChat(state: CoreState, now: number): StepResult {
  if (state.chat === null) return { state, effects: NOTHING };
  const closed: CoreState = { ...state, chat: null };
  if (state.behavior.kind !== 'chat') return { state: closed, effects: NOTHING };
  return {
    state: { ...closed, behavior: { kind: 'idle', anim: state.character.idle, since: now, until: null }, wakeAt: now },
    effects: NOTHING,
  };
}

/** The model is working (waiting, tool calls): think. */
export function onThinking(state: CoreState, now: number): StepResult {
  return toPhase(state, 'thinking', now, (session) => body(state, session, now));
}

/**
 * `say` started: the reply's emotion first (one of `CHAT_EMOTIONS` the pack has; `neutral`, none, any other name or
 * one the pack lacks skip it) for `CHAT_EMOTION_HOLD_MS`, then the talk body (`advanceChat`).
 */
export function onTalking(state: CoreState, emotion: string | null, now: number): StepResult {
  return toPhase(state, 'talking', now, (session) => {
    if (!showsEmotion(state, emotion)) return body(state, session, now);
    return pose(state, 'talking', emotion, session.side, now + CHAT_EMOTION_HOLD_MS, now);
  });
}

/**
 * The reply ended: its action once (`AI_ACTIONS`, for its `holdMs`), then attending (`advanceChat`). An action whose
 * anim is the one already shown would be invisible (`point_at_chat` while talking, `jump` during a `happy` beat), so
 * it falls back to `AI_ACTION_FALLBACK` (plan M2-17 review); one the pack cannot show is skipped.
 */
export function onDone(state: CoreState, action: AiActionId | null, now: number): StepResult {
  return toPhase(state, 'listening', now, (session) => {
    const shown = state.behavior.kind === 'chat' ? state.behavior.anim : null;
    const candidates = action === null ? [] : [action, AI_ACTION_FALLBACK];
    const id = candidates.find((candidate) => {
      const { anim } = AI_ACTIONS[candidate];
      return anim !== shown && has(state, anim);
    });
    if (id === undefined) return body(state, session, now);
    const def = AI_ACTIONS[id];
    const facing = def.facing === 'chat' ? session.side : 'front';
    return pose(state, 'acting', def.anim, facing, now + def.holdMs, now);
  });
}

/**
 * Records the turn's phase in the session; the body follows only while the chat is on stage (during a drag it resumes
 * the phase after the landing). No chat open: nothing.
 */
function toPhase(state: CoreState, phase: Body, now: number, show: (session: ChatSession) => StepResult): StepResult {
  if (state.chat === null) return { state, effects: NOTHING };
  const session: ChatSession = { ...state.chat, phase };
  const recorded: CoreState = { ...state, chat: session };
  if (state.behavior.kind !== 'chat') return { state: recorded, effects: NOTHING };
  return withSession(show(session), session);
}

const withSession = (result: StepResult, session: ChatSession): StepResult => ({
  state: { ...result.state, chat: session },
  effects: result.effects,
});

/** A beat (emotion, action) ran out: the session's body. Not due, or not chatting: unchanged. */
export function advanceChat(state: CoreState, now: number): StepResult {
  const { behavior, chat } = state;
  if (behavior.kind !== 'chat' || chat === null || behavior.until === null || now < behavior.until) {
    // Nothing due of its own: a stale deadline is dropped (or set back to the beat's end), never acted on.
    const wakeAt = behavior.until;
    return { state: state.wakeAt === wakeAt ? state : { ...state, wakeAt }, effects: NOTHING };
  }
  return body(state, chat, now);
}

/**
 * The step's end: a chat still open while hidden or a switch is on stage, or once the user went away (a lock or a
 * suspend; opening the chat clears `away`, so it is set only by one that came while open), is over (`EndChat`, main
 * aborts the turn and closes the bubble); the turn in flight is dropped. Away: the chat closes as a user close does and
 * presence settles, so it falls asleep now (or after a drag / fall / landing ends).
 */
export function endChat(state: CoreState, now: number): StepResult {
  if (state.chat === null) return { state, effects: NOTHING };
  const reason = blockedBy(state) ?? (state.presence.away === null ? null : 'away');
  if (reason === null) return { state, effects: NOTHING };
  const end: Effect = { type: 'EndChat', reason };
  if (reason !== 'away') return { state: { ...state, chat: null }, effects: [end] };
  const closed = closeChat(state, now);
  const slept = settle(closed.state, now);
  return { state: slept.state, effects: [...closed.effects, ...slept.effects, end] };
}
