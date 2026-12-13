// Input sanity checks (rules/core.md): the core never throws on sensor or user data. A broken value is refused
// with a reason, and the caller keeps its state unchanged. Bounds come from content/behavior.ts.
import { AI_ACTION_IDS, CHAT_EMOTIONS } from '../content/ai-actions.ts';
import { INPUT_LIMITS } from '../content/behavior.ts';
import { DEV_FACT_ONLY, DEV_REACTIONS, DEV_SLOT_ID_MAX } from '../content/dev.ts';
import { MOOD_RANGE } from '../content/mood.ts';
import { IDLE_NAMES } from '../shared/anim.ts';
import { ANIM_NAME_MAX, PACK_LIMITS } from '../shared/limits.ts';
import {
  CHAT_SIDES,
  type AnimName,
  type CharacterId,
  type CharacterRef,
  type CoreEvent,
  type MoodState,
  type PointerInput,
  type RejectReason,
  type World,
} from './types.ts';
import { NOTIFY_LEVELS, type DevSignal } from './dev/signals.ts';

type Check = RejectReason | undefined;

const finite = (...values: readonly number[]): Check =>
  values.every((value) => Number.isFinite(value)) ? undefined : 'non-finite';

const within = (min: number, max: number, ...values: readonly number[]): Check =>
  finite(...values) ?? (values.every((value) => value >= min && value <= max) ? undefined : 'out-of-range');

const coords = (...values: readonly number[]): Check =>
  within(-INPUT_LIMITS.coordDip, INPUT_LIMITS.coordDip, ...values);

const first = (...checks: readonly (() => Check)[]): Check => {
  for (const check of checks) {
    const reason = check();
    if (reason !== undefined) return reason;
  }
  return undefined;
};

const length = (max: number, value: string): Check =>
  value.length >= 1 && value.length <= max ? undefined : 'out-of-range';

const id = (value: string): Check => length(PACK_LIMITS.idMax, value);

const unique = (values: readonly string[]): Check => (new Set(values).size === values.length ? undefined : 'duplicate');

export function checkWorld(world: World): Check {
  const { workArea, windows, scale, scaleFactor, tzOffsetMin } = world;
  return first(
    () => within(1, INPUT_LIMITS.coordDip, workArea.width, workArea.height),
    () => finite(scale, scaleFactor),
    () => (Number.isInteger(scale) && scale >= 1 && scaleFactor > 0 ? undefined : 'out-of-range'),
    () => within(-INPUT_LIMITS.tzOffsetMin, INPUT_LIMITS.tzOffsetMin, tzOffsetMin),
    () => (windows.length <= INPUT_LIMITS.windows ? undefined : 'too-many'),
    () => unique(windows.map((window) => window.id)),
    ...windows.map(
      ({ id: windowId, rect }) =>
        () =>
          first(
            () => coords(rect.x, rect.y),
            () => within(INPUT_LIMITS.windowMinDip, INPUT_LIMITS.coordDip, rect.width, rect.height),
            () => id(windowId),
          ),
    ),
  );
}

export function checkMood({ mood, affinity, updatedAt }: MoodState): Check {
  return first(
    () => finite(updatedAt),
    () => within(MOOD_RANGE.min, MOOD_RANGE.max, mood, affinity),
  );
}

export type CharacterCheck =
  { readonly ok: true; readonly character: CharacterRef } | { readonly ok: false; readonly reason: RejectReason };

/** Checks a pack's id and animation names and derives its base idle (the only source of `no-idle`). */
export function toCharacterRef(characterId: CharacterId, anims: readonly AnimName[]): CharacterCheck {
  const reason = first(
    () => id(characterId),
    () => (anims.length <= PACK_LIMITS.animationsMax ? undefined : 'too-many'),
    ...anims.map((name) => () => length(ANIM_NAME_MAX, name)),
  );
  if (reason !== undefined) return { ok: false, reason };
  // The pack's base idle (`idle_a` on the rig, `idle` allowed by SPEC §5.1).
  const idle = IDLE_NAMES.find((name) => anims.includes(name));
  if (idle === undefined) return { ok: false, reason: 'no-idle' };
  return { ok: true, character: { id: characterId, anims, idle } };
}

export function checkCharacter(characterId: CharacterId, anims: readonly AnimName[]): Check {
  const result = toCharacterRef(characterId, anims);
  return result.ok ? undefined : result.reason;
}

function checkInput(input: PointerInput): Check {
  switch (input.kind) {
    case 'pointer':
    case 'context-menu':
      return coords(input.x, input.y);
    case 'drag-end':
      // Speed only has to be a number: physics clamps a fast fling (M1-08).
      return coords(input.x, input.y) ?? finite(input.vx, input.vy);
    case 'hover':
    case 'pointer-leave':
    case 'click':
    case 'drag-start':
      return undefined;
  }
}

const oneOf = (allowed: readonly string[], value: string): Check =>
  allowed.includes(value) ? undefined : 'out-of-range';

/**
 * A `turn` event's payload: the emotion is any bounded name (one outside `CHAT_EMOTIONS` shows no beat, never a
 * rejection), the action one of `AI_ACTION_IDS`.
 */
function checkTurn(event: Extract<CoreEvent, { type: 'turn' }>): Check {
  switch (event.phase) {
    case 'thinking':
      return undefined;
    case 'talking':
      return event.emotion === null ? undefined : length(ANIM_NAME_MAX, event.emotion);
    case 'done':
      return event.action === null ? undefined : oneOf(AI_ACTION_IDS, event.action);
  }
}

/** Every `source.kind` the core knows: the reaction rows and the fact-only signals (`helpers-stop`). */
const DEV_SIGNAL_KEYS: ReadonlySet<string> = new Set([...Object.keys(DEV_REACTIONS), ...DEV_FACT_ONLY]);

/**
 * A `dev` signal (M4-03): its `source.kind` names a `DEV_REACTIONS` row or a fact-only signal, a slot id is 1…`DEV_SLOT_ID_MAX` chars, a run
 * id a positive safe integer, an emote one of `CHAT_EMOTIONS`, a notify level one of `NOTIFY_LEVELS`. Main parses the
 * hook / MCP / CI input with zod first; this keeps the core from acting on anything that slipped past the types.
 */
function checkDev(signal: DevSignal): Check {
  const key: string = `${signal.source}.${signal.kind}`;
  if (!DEV_SIGNAL_KEYS.has(key)) return 'out-of-range';
  switch (signal.source) {
    case 'agent':
      return typeof signal.slot === 'string' ? length(DEV_SLOT_ID_MAX, signal.slot) : 'out-of-range';
    case 'ci':
      return Number.isSafeInteger(signal.runId) && signal.runId >= 1 ? undefined : 'out-of-range';
    case 'handoff':
      return undefined;
    case 'mcp':
      switch (signal.kind) {
        case 'emote':
          return oneOf(CHAT_EMOTIONS, signal.emotion);
        case 'notify':
          return oneOf(NOTIFY_LEVELS, signal.level);
        case 'say':
          return undefined;
      }
  }
}

/** Why `event` (at `now`) is unusable, or undefined when it is fine. */
export function checkEvent(event: CoreEvent, now: number): Check {
  const clock = finite(now);
  if (clock !== undefined) return clock;
  switch (event.type) {
    case 'world':
      return checkWorld(event.world);
    case 'input':
      return checkInput(event.input);
    case 'user-idle':
      return within(0, Number.MAX_SAFE_INTEGER, event.idleMs);
    case 'switch':
      return id(event.to) ?? checkMood(event.mood);
    case 'character-loaded':
      return event.ok ? checkCharacter(event.id, event.anims) : id(event.id);
    case 'chat':
      return event.op === 'open' ? oneOf(CHAT_SIDES, event.side) : undefined;
    case 'turn':
      return checkTurn(event);
    case 'dev':
      return checkDev(event.signal);
    case 'tick':
    case 'power':
    case 'visibility':
    case 'menu-closed':
    case 'app':
      return undefined;
  }
}
