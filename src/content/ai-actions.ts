// Reply actions → body (SPEC §6.2, plan M2 Design → Content). The model's optional `action` is one of these ids; the
// body plays an animation every built-in pack already has, so no new pose is needed (a real pointing pose is an
// optional M1b art item: `point_at_chat` then maps to it here, nothing else changes). Data only.
import type { AnimName } from '../core/types.ts';

export const AI_ACTION_IDS = ['wave', 'jump', 'point_at_chat'] as const;
export type AiActionId = (typeof AI_ACTION_IDS)[number];

export interface AiActionDef {
  readonly anim: AnimName;
  /** `chat` = face toward the chat bubble's side; `front` = toward the user. */
  readonly facing: 'chat' | 'front';
  /** How long the action pose shows before the character settles back to attending, ms. */
  readonly holdMs: number;
}

export const AI_ACTIONS = {
  wave: { anim: 'wave', facing: 'front', holdMs: 1_500 },
  // No jump pose: the happy loop reads as a hop of joy.
  jump: { anim: 'happy', facing: 'front', holdMs: 1_200 },
  // No pointing pose: the talk pose turned toward the bubble.
  point_at_chat: { anim: 'talk', facing: 'chat', holdMs: 1_500 },
} as const satisfies Record<AiActionId, AiActionDef>;

/**
 * The action played instead when the requested one's anim is the pose already shown (`point_at_chat` while talking,
 * `jump` during a `happy` beat) and would be invisible (plan M2-17 review). Its anim must differ from every other
 * action's, or the fallback could be invisible too (content test).
 */
export const AI_ACTION_FALLBACK: AiActionId = 'wave';

/** The reply emotion that means "no particular one" (the reply schema's resting value, plan M2 Design → Shared). */
export const NEUTRAL = 'neutral';

/**
 * The reply schema's `emotion` values (M2-15 builds the schema from these): the emotion anims every built-in pack has
 * (`*_EMOTIONS` in `assets-src/characters/<id>/body.ts`, content test) plus `NEUTRAL`. The chat body shows only these;
 * any other name (a pose such as `walk` or `sleep`) counts as no emotion.
 */
export const CHAT_EMOTIONS = ['happy', 'think', 'worried', 'startle', NEUTRAL] as const;
export type ChatEmotion = (typeof CHAT_EMOTIONS)[number];

/** The chat body between actions (SPEC §6.1): thinking while waiting / running tools, talking while `say` streams, attending otherwise. */
export const CHAT_BODY = { thinking: 'think', talking: 'talk', attending: 'idle_a' } as const satisfies Record<
  'thinking' | 'talking' | 'attending',
  AnimName
>;

/**
 * How long the reply's emotion shows before the talk body takes over (SPEC §6.1: the emotion as soon as it arrives,
 * then `talk` while `say` streams). ≈ one emotion loop; persona-designer / owner tune it with the M2-30 capture series.
 */
export const CHAT_EMOTION_HOLD_MS = 1_200;
