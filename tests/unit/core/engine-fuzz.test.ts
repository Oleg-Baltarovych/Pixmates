// Engine replay and fuzz (plan M1-14, acceptance 1): a seeded 1 h script replays byte-identically, a run split in two
// through a JSON copy of the state replays like the whole, and long seeded random event streams (windows appearing,
// moving and closing, work-area and scale changes, pointer gestures — some aimed at the character — drags and flings,
// menus, chat open/close and turn phases (M2-07), idle/power/visibility reports, switches with good, failed and late loads, fractional times, the clock
// stepping back) never break the engine's invariants after any step, nor those of its effect stream.
import { describe, expect, it } from 'vitest';
import { CHAT_EMOTIONS } from '../../../src/content/ai-actions.ts';
import { THROTTLE, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { DEV_REACTIONS, DEV_SLOTS_MAX } from '../../../src/content/dev.ts';
import { AGENT_KINDS, CI_KINDS, NOTIFY_LEVELS, reactionKeyOf, type DevSignal } from '../../../src/core/dev/signals.ts';
import { SPRITE_FRAME_HEIGHT_ART, WELCOME } from '../../../src/content/stage.ts';
import { nextFloat } from '../../../src/core/rng.ts';
import { ANIM_NAME_MAX } from '../../../src/shared/limits.ts';
import { sensingOf, type Sensing } from '../../../src/core/sensing.ts';
import { lineVerdict } from '../../../src/core/behavior/throttle.ts';
import type {
  Behavior,
  CoreEvent,
  CoreState,
  DesktopWindow,
  Effect,
  MoodState,
  PowerState,
  RngState,
  World,
} from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { drive, driveFrom, effectsOf, input, shows, type Entry, type Script } from '../../fixtures/engine.ts';
import { runId as id } from '../../fixtures/run-id.ts';

type ShowEffect = Extract<Effect, { type: 'Show' }>;

/** A tiny seeded generator for the test's own draws (the core's RNG, kept apart from the state's). */
class Draw {
  #rng: RngState;
  constructor(seed: number) {
    this.#rng = seed >>> 0;
  }
  float(): number {
    const next = nextFloat(this.#rng);
    this.#rng = next.state;
    return next.value;
  }
  range(min: number, max: number): number {
    return min + this.float() * (max - min);
  }
  int(min: number, maxInclusive: number): number {
    return Math.floor(this.range(min, maxInclusive + 1));
  }
  chance(p: number): boolean {
    return this.float() < p;
  }
  pick<T>(items: readonly T[]): T {
    const item = items[this.int(0, items.length - 1)];
    if (item === undefined) throw new Error('empty pick');
    return item;
  }
}

const IDS = ['pixmates.goth', 'pixmates.witch', 'pixmates.maid'] as const;
const ANIMS = makeCharacter().anims;
/** Emotion names a turn may carry: the chat emotions, pack poses that are none (some in the fuzz pack), any other. */
const EMOTION_NAMES = [...CHAT_EMOTIONS, ...ANIMS, 'fall', 'land', 'drag', 'sleep', 'sit_edge', 'talk', 'sad'] as const;
const LETTERS = Array.from('abcdefghijklmnopqrstuvwxyz_');
const MOOD: MoodState = { mood: 60, affinity: 5, updatedAt: 0 };
/** Aimed gestures: samples this far apart (inside the startle span), a swipe ±this far through the body, a circle. */
const GESTURE_GAP_MS = 60;
const SWIPE_HALF_DIP = 150;
const CIRCLE_SAMPLES = 12;
const CIRCLE_RADIUS_DIP = 40;

function randomWorld(draw: Draw, previous: World): World {
  const workArea = draw.chance(0.1)
    ? { width: draw.pick([1280, 1536, 1920, 2560]), height: draw.pick([680, 824, 1032, 1392]) }
    : previous.workArea;
  const windows: DesktopWindow[] = Array.from({ length: draw.int(0, 5) }, (_, i) => ({
    id: `w${String(draw.int(0, 7))}-${String(i)}`,
    rect: {
      x: draw.range(-200, workArea.width),
      y: draw.range(-100, workArea.height),
      width: draw.range(1, 1_400),
      height: draw.range(1, 900),
    },
  }));
  return {
    ...previous,
    workArea,
    windows,
    scale: draw.chance(0.05) ? draw.int(2, 5) : previous.scale,
    scaleFactor: draw.chance(0.05) ? draw.pick([1, 1.25, 1.5]) : previous.scaleFactor,
    layer: draw.chance(0.03) ? draw.pick(['on-top', 'desktop'] as const) : previous.layer,
  };
}

/** The body centre the cursor gestures measure against: the middle of the sprite frame above the foot pivot. */
function centreOf({ world, pos }: CoreState): { x: number; y: number } {
  const artDip = world.scale / world.scaleFactor;
  return { x: pos.x, y: pos.y - (SPRITE_FRAME_HEIGHT_ART * artDip) / 2 };
}

/**
 * A random but plausible event stream. Given the state the run has reached (the fuzz), some pointer runs are aimed at
 * the character — a fast swipe through its body (startle) or a circle around it (petting); without one (the fixed
 * scripts) pointers land anywhere. The last switch target is tracked so loads answer it (or not).
 */
class Stream {
  readonly #draw: Draw;
  #now = 1_000;
  #world = makeWorld();
  #requested: string | null = null;
  #left: number;
  readonly #gesture: CoreEvent[] = [];

  constructor(seed: number, events: number) {
    this.#draw = new Draw(seed);
    this.#left = events;
  }

  next(state: CoreState | null): readonly [number, CoreEvent] | null {
    if (this.#left <= 0) return null;
    this.#left -= 1;
    const queued = this.#gesture.shift();
    if (queued !== undefined) {
      this.#now += GESTURE_GAP_MS;
      return [this.#now, queued];
    }
    const draw = this.#draw;
    this.#now = draw.chance(0.03) ? this.#now - draw.range(0, 60_000) : this.#now + draw.range(0, 3_000);
    if (state !== null && draw.chance(0.04)) this.#aim(state);
    return [this.#now, this.#gesture.shift() ?? this.#event()];
  }

  /** Queues a swipe through the body or a circle around it, sampled `GESTURE_GAP_MS` apart. */
  #aim(state: CoreState): void {
    const { x, y } = centreOf(state);
    const samples = this.#draw.chance(0.5)
      ? [
          { x: x - SWIPE_HALF_DIP, y },
          { x: x + SWIPE_HALF_DIP, y },
        ]
      : Array.from({ length: CIRCLE_SAMPLES + 1 }, (_, i) => {
          const a = (i / CIRCLE_SAMPLES) * 2 * Math.PI;
          return { x: x + CIRCLE_RADIUS_DIP * Math.cos(a), y: y + CIRCLE_RADIUS_DIP * Math.sin(a) };
        });
    for (const sample of samples) this.#gesture.push(input({ kind: 'pointer', ...sample }));
  }

  #event(): CoreEvent {
    const draw = this.#draw;
    const { workArea } = this.#world;
    if (draw.chance(0.06)) return { type: 'dev', signal: this.#signal() };
    const roll = draw.float();
    if (roll < 0.12) {
      this.#world = randomWorld(draw, this.#world);
      return { type: 'world', world: this.#world };
    }
    if (roll < 0.35) {
      return input({ kind: 'pointer', x: draw.range(0, workArea.width), y: draw.range(0, workArea.height) });
    }
    if (roll < 0.4) return input({ kind: 'pointer-leave' });
    if (roll < 0.47) return input({ kind: 'hover', overOpaque: draw.chance(0.5) });
    if (roll < 0.55) return input({ kind: 'click' });
    if (roll < 0.6) return input({ kind: 'drag-start' });
    if (roll < 0.65) {
      return input({
        kind: 'drag-end',
        x: draw.range(-50, workArea.width + 50),
        y: draw.range(-50, workArea.height + 50),
        vx: draw.range(-20_000, 20_000),
        vy: draw.range(-20_000, 20_000),
      });
    }
    if (roll < 0.68) return input({ kind: 'context-menu', x: draw.range(0, 500), y: draw.range(0, 500) });
    if (roll < 0.71) return { type: 'menu-closed' };
    if (roll < 0.78) {
      return { type: 'user-idle', idleMs: draw.chance(0.5) ? 0 : draw.range(0, 2 * USER_IDLE_SLEEP_MS) };
    }
    if (roll < 0.82) return { type: 'power', state: draw.pick<PowerState>(['lock', 'unlock', 'suspend', 'resume']) };
    if (roll < 0.85) return { type: 'visibility', shown: draw.chance(0.6) };
    if (roll < 0.9) {
      this.#requested = draw.pick(IDS);
      return { type: 'switch', to: this.#requested, mood: MOOD };
    }
    const requested = this.#requested;
    if (roll < 0.95 && requested !== null) {
      return draw.chance(0.85)
        ? { type: 'character-loaded', id: requested, ok: true, anims: draw.chance(0.8) ? ANIMS : ['idle_a'] }
        : { type: 'character-loaded', id: requested, ok: false };
    }
    if (roll < 0.955) return { type: 'chat', op: 'open', side: draw.pick(['left', 'right'] as const) };
    if (roll < 0.97) return { type: 'chat', op: 'close' };
    if (roll < 0.99) return this.#turn();
    if (roll < 0.992) return { type: 'app', op: 'first-run' };
    return { type: 'tick' };
  }

  /** A dev signal (M4-03): a few session slots (more than `DEV_SLOTS_MAX` now and then), a few run ids, every kind. */
  #signal(): DevSignal {
    const draw = this.#draw;
    const roll = draw.float();
    if (roll < 0.6) {
      const slot = `s${String(draw.chance(0.9) ? draw.int(0, 2) : draw.int(0, DEV_SLOTS_MAX + 2))}`;
      return { source: 'agent', kind: draw.pick(AGENT_KINDS), slot };
    }
    if (roll < 0.8) return { source: 'ci', kind: draw.pick(CI_KINDS), runId: id(draw.int(1, 4)) };
    if (roll < 0.85) return { source: 'handoff', kind: 'taken' };
    if (roll < 0.9) return { source: 'mcp', kind: 'emote', emotion: draw.pick(CHAT_EMOTIONS) };
    if (roll < 0.95) return { source: 'mcp', kind: 'say' };
    return { source: 'mcp', kind: 'notify', level: draw.pick(NOTIFY_LEVELS) };
  }

  /** A turn phase with a random emotion / action (chat emotions, pack poses, random names, `neutral`, none). */
  #turn(): CoreEvent {
    const draw = this.#draw;
    const phase = draw.pick(['thinking', 'talking', 'done'] as const);
    if (phase === 'thinking') return { type: 'turn', phase };
    if (phase === 'talking') return { type: 'turn', phase, emotion: this.#emotion() };
    return { type: 'turn', phase, action: draw.pick([null, 'wave', 'jump', 'point_at_chat'] as const) };
  }

  #emotion(): string | null {
    const draw = this.#draw;
    const roll = draw.float();
    if (roll < 0.1) return null;
    if (roll < 0.8) return draw.pick(EMOTION_NAMES);
    const length = draw.int(1, ANIM_NAME_MAX);
    return Array.from({ length }, () => draw.pick(LETTERS)).join('');
  }
}

/** A fixed script (nothing aimed): the same stream whatever the state. */
function randomScript(seed: number, events: number): Script {
  const stream = new Stream(seed, events);
  const script: (readonly [number, CoreEvent])[] = [];
  for (let item = stream.next(null); item !== null; item = stream.next(null)) script.push(item);
  return script;
}

const TIMED: ReadonlySet<Behavior['kind']> = new Set([
  'turn',
  'walk',
  'react',
  'fall',
  'land',
  'switch_out',
  'switch_in',
]);
const RESTING: ReadonlySet<Behavior['kind']> = new Set(['idle', 'sit_edge', 'activity']);
/** States shown as a still pose at `pos`. */
const STILL: ReadonlySet<Behavior['kind']> = new Set([
  'idle',
  'sit_edge',
  'activity',
  'react',
  'land',
  'menu',
  'chat',
  'sleep',
  'turn',
]);
/** The only states an open chat lives in: its own, or a drag and its flight (it resumes after the landing). */
const CHAT_HOLDERS: ReadonlySet<Behavior['kind']> = new Set(['chat', 'drag', 'fall', 'land']);
const EPS = 1e-6;

/** The step's `Show` against the state it ends in: the stage shows the character where the core has it. */
function showMismatch({ motion }: ShowEffect, state: CoreState): string | null {
  const { behavior, pos } = state;
  const walkFrom = (x0: number): string | null =>
    motion.kind === 'walk' && motion.x0 === x0 ? null : `${behavior.kind} shown as ${motion.kind}`;
  switch (behavior.kind) {
    case 'hidden':
      return 'Show while hidden';
    case 'fall':
      return motion.kind === 'path' ? null : `fall shown as ${motion.kind}`;
    case 'walk':
      return walkFrom(behavior.x0);
    case 'drag':
      return motion.kind === 'still' && motion.x === pos.x ? null : 'drag shown away from pos.x';
    case 'switch_in':
      if (behavior.mode === 'walk') return walkFrom(behavior.x0);
      break;
    case 'switch_out':
      if (behavior.mode === 'walk' && behavior.leg === 'walk') return walkFrom(pos.x);
      break;
    default:
      if (!STILL.has(behavior.kind)) return `unexpected ${behavior.kind}`;
  }
  if (motion.kind !== 'still') return `${behavior.kind} shown as ${motion.kind}`;
  if (motion.x !== pos.x || motion.y !== pos.y) {
    return `shown at (${String(motion.x)}, ${String(motion.y)}), pos (${String(pos.x)}, ${String(pos.y)})`;
  }
  return null;
}

/** The switch bookkeeping comes as one run: PersistMood(old) → CommitSwitch(new) → PersistActive(new). */
function commitMismatch(effects: readonly Effect[]): string | null {
  for (const [index, effect] of effects.entries()) {
    if (effect.type !== 'CommitSwitch') continue;
    const before = effects[index - 1];
    const after = effects[index + 1];
    if (before?.type !== 'PersistMood' || after?.type !== 'PersistActive' || after.id !== effect.id) {
      return 'CommitSwitch not between PersistMood and PersistActive';
    }
  }
  return null;
}

/** Every invariant after one step; returns the first broken one (with context) or null. */
function broken({ now, event, result }: Entry): string | null {
  const { state, effects, wakeAt } = result;
  const { behavior, pos, world } = state;
  const at = `${behavior.kind} after ${event.type}${event.type === 'input' ? `:${event.input.kind}` : ''} at ${String(now)}`;
  if (wakeAt !== null && !(wakeAt > now)) return `wakeAt ${String(wakeAt)} not ahead: ${at}`;
  if ((TIMED.has(behavior.kind) || RESTING.has(behavior.kind)) && wakeAt === null) return `no deadline: ${at}`;
  if (TIMED.has(behavior.kind) && behavior.until !== null && behavior.until < behavior.since)
    return `until < since: ${at}`;
  if (![pos.x, pos.y, behavior.since].every(Number.isFinite)) return `non-finite: ${at}`;
  const { width, height } = world.workArea;
  if (pos.x < -EPS || pos.x > width + EPS || pos.y < -EPS || pos.y > height + EPS) {
    return `pos (${String(pos.x)}, ${String(pos.y)}) outside ${String(width)}×${String(height)}: ${at}`;
  }
  if (behavior.kind === 'walk' && (behavior.x1 < -EPS || behavior.x1 > width + EPS)) return `walk x1 outside: ${at}`;
  if (pos.surface.kind === 'floor' && Math.abs(pos.y - height) > EPS) return `floor y ${String(pos.y)}: ${at}`;
  const { surface } = pos;
  if (surface.kind === 'window_top' && !world.windows.some((w) => w.id === surface.id)) {
    return `stale window top ${surface.id}: ${at}`;
  }
  if (world.layer === 'desktop' && surface.kind !== 'floor' && behavior.kind !== 'hidden' && behavior.kind !== 'drag') {
    return `window top on the desktop layer: ${at}`;
  }
  if (behavior.kind === 'chat' && state.chat === null) return `chat without a session: ${at}`;
  if (state.chat !== null && !CHAT_HOLDERS.has(behavior.kind)) return `chat open while ${behavior.kind}: ${at}`;
  if (state.chat !== null && state.presence.away !== null) return `chat open while away: ${at}`;
  const { dev } = state;
  if (dev.slots.length > DEV_SLOTS_MAX) return `${String(dev.slots.length)} dev slots: ${at}`;
  if (dev.slots.some((slot) => slot.helpers < 0)) return `negative helpers: ${at}`;
  if (new Set(dev.slots.map((slot) => slot.id)).size !== dev.slots.length) return `duplicate dev slot: ${at}`;
  if (behavior.kind === 'hidden' && dev.pending.length > 0) return `dev signals queued while hidden: ${at}`;
  if (behavior.kind === 'chat' && behavior.phase === 'talking' && behavior.until !== null) {
    if (!(CHAT_EMOTIONS as readonly string[]).includes(behavior.anim)) return `beat of ${behavior.anim}: ${at}`;
  }
  if (behavior.kind === 'chat' && state.wakeAt !== behavior.until) return `chat wakeAt ≠ its beat: ${at}`;
  const shown = shows(effects);
  if (shown.length > 1) return `${String(shown.length)} Shows: ${at}`;
  if (effects.some((effect) => effect.type === 'Rejected')) return `rejected: ${at}`;
  for (const { motion } of shown) {
    const numbers =
      motion.kind === 'path'
        ? motion.segments.flatMap((s) => [s.x0, s.y0, s.vx, s.vy, s.durationMs, s.gravity])
        : motion.kind === 'walk'
          ? [motion.x0, motion.y, motion.steps, motion.stepDip]
          : [motion.x, motion.y];
    if (!numbers.every(Number.isFinite)) return `non-finite motion: ${at}`;
  }
  const [last] = shown;
  const problem = (last === undefined ? null : showMismatch(last, state)) ?? commitMismatch(effects);
  return problem === null ? null : `${problem}: ${at}`;
}

/**
 * A dev signal while hidden or away (lock / suspend) shows nothing: its step's effects are those a plain tick at the
 * same `now` would have had (deadlines caught up), only the dev memory may differ.
 */
function silencedMismatch({ now, event, result }: Entry, before: CoreState): string | null {
  if (event.type !== 'dev') return null;
  const { presence, behavior } = before;
  if (presence.shown && behavior.kind !== 'hidden' && presence.away === null) return null;
  const ticked = step(before, { type: 'tick' }, now);
  return JSON.stringify(ticked.effects) === JSON.stringify(result.effects)
    ? null
    : `dev signal shown while hidden or away: ${behavior.kind} at ${String(now)}`;
}

/**
 * The first-run welcome (MD-06): only while armed, never again after it; told with the `wave` activity on stage (so
 * never hidden, away, asleep, dragged or falling) and never with a chat open.
 */
function welcomeMismatch({ now, result }: Entry, before: CoreState): string | null {
  const told = effectsOf(result.effects, 'Notice').filter((effect) => effect.notice.kind === 'welcome');
  if (told.length === 0) return null;
  const at = String(now);
  if (told.length > 1 || (before.welcome.kind !== 'waiting' && before.welcome.kind !== 'settling'))
    return `welcome not armed or told twice at ${at}`;
  const { state } = result;
  if (state.welcome.kind !== 'done') return `welcome told but not done at ${at}`;
  if (state.behavior.kind !== 'activity' || state.behavior.id !== WELCOME.activity)
    return `welcome without wave at ${at}`;
  if (silencedAt(state) || state.chat !== null) return `welcome while hidden, away or chatting at ${at}`;
  return null;
}

/**
 * Dev notices (M4-04): at most one per step, only for a dev signal; a character line only when the line gap (unless its
 * row is `gapExempt`, D-51) and quiet hours allowed it before the step, and it stamps `lastLineAt`; agent words never
 * stamp it. The first-run welcome is checked apart (`welcomeMismatch`).
 */
function noticeMismatch({ now, event, result }: Entry, before: CoreState): string | null {
  const told = effectsOf(result.effects, 'Notice').filter((effect) => effect.notice.kind !== 'welcome');
  const stamped = result.state.throttle.lastLineAt !== before.throttle.lastLineAt;
  if (told.length > 1) return `${String(told.length)} Notices at ${String(now)}`;
  const [notice] = told;
  if (notice === undefined) return stamped ? `line gap stamped without a notice at ${String(now)}` : null;
  if (event.type !== 'dev') return `Notice after ${event.type} at ${String(now)}`;
  const agentWords = notice.notice.kind === 'quote' || notice.notice.kind === 'notify';
  if (agentWords) return stamped ? `agent words stamped the line gap at ${String(now)}` : null;
  const rules = { ...THROTTLE, tzOffsetMin: before.world.tzOffsetMin };
  const key = reactionKeyOf(event.signal);
  const exempt = key !== null && DEV_REACTIONS[key].gapExempt;
  const since = exempt ? null : before.throttle.lastLineAt;
  if (!lineVerdict(since, now, rules).ok) return `line inside the gap or quiet hours at ${String(now)}`;
  return result.state.throttle.lastLineAt === now ? null : `line not stamped at ${String(now)}`;
}

const silencedAt = ({ presence, behavior }: CoreState): boolean =>
  !presence.shown || behavior.kind === 'hidden' || presence.away !== null;

/**
 * Mood (M4-04 review): the active character's `PersistMood` (a switch's commit aside) comes at most once per step, never
 * while hidden or away before or after it, and only from a reaction shown in that step — a reaction entered now
 * (petting, or a dev reaction live or dequeued) or a dev mark over an open chat. So a dev signal that is queued, dropped
 * or silenced moves no mood; `silencedMismatch` alone covers only the dev event's own step.
 */
function moodMismatch({ now, event, result }: Entry, before: CoreState): string | null {
  if (effectsOf(result.effects, 'CommitSwitch').length > 0) return null;
  const persisted = effectsOf(result.effects, 'PersistMood');
  if (persisted.length === 0) return null;
  const after = result.state;
  const at = `${after.behavior.kind} after ${event.type} at ${String(now)}`;
  if (persisted.length > 1) return `${String(persisted.length)} PersistMoods: ${at}`;
  if (silencedAt(before) || silencedAt(after)) return `PersistMood while hidden or away: ${at}`;
  const entered = after.behavior.kind === 'react' && after.behavior.since === now;
  const marked = event.type === 'dev' && after.chat !== null;
  return entered || marked ? null : `PersistMood without a reaction shown: ${at}`;
}

/** Replays the net `SetSensing`s from the start's cadence: after every step it must equal `sensingOf` the state. */
function sensingTracker(start: CoreState): (entry: Entry) => string | null {
  let current: Sensing = sensingOf(start);
  return ({ now, result }) => {
    const set = effectsOf(result.effects, 'SetSensing');
    if (set.length > 1) return `${String(set.length)} SetSensing at ${String(now)}`;
    const [change] = set;
    if (change !== undefined) current = { desktop: change.desktop, idle: change.idle };
    const want = sensingOf(result.state);
    return current.desktop === want.desktop && current.idle === want.idle
      ? null
      : `sensing ${JSON.stringify(current)} ≠ ${JSON.stringify(want)} at ${String(now)}`;
  };
}

/** States the fuzz must reach across its seeds, so the invariants were checked in each. */
const REQUIRED_KINDS: readonly Behavior['kind'][] = [
  'drag',
  'menu',
  'chat',
  'switch_in',
  'switch_out',
  'sleep',
  'hidden',
  'react',
  'fall',
  'land',
  'walk',
];

describe('replay determinism', () => {
  it('a seeded 1 h script replays to a byte-identical effect log', () => {
    const script = randomScript(2026, 2_400).filter(([, event]) => event.type !== 'tick');
    // Spread over one hour with the clock always moving forward.
    const hour: Script = script.map(([, event], i) => [1_000 + (i * 3_600_000) / script.length, event]);
    const a = drive(makeCoreState({}, { seed: 11 }), hour, 3_601_000);
    const b = drive(makeCoreState({}, { seed: 11 }), hour, 3_601_000);
    expect(a.log.length).toBeGreaterThan(hour.length);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(b.log));
  });

  it('a run stopped, its state JSON round-tripped and carried on matches the uninterrupted run', () => {
    const script = randomScript(31, 3_000);
    const endAt = (script.at(-1)?.[0] ?? 0) + 60_000;
    const start = makeCoreState({}, { seed: 31 });
    const whole = drive(start, script, endAt);
    const half = drive(start, script.slice(0, 1_500));
    // The state is plain data (what M1-19 persists): a JSON copy is the same state.
    // JSON.parse is untyped; the toEqual right after checks the copy is the same state.
    const copy = JSON.parse(JSON.stringify(half.state)) as CoreState;
    expect(copy).toEqual(half.state);
    const rest = driveFrom({ ...half, state: copy }, script.slice(1_500), endAt);
    expect(half.log.length).toBeGreaterThan(1_500);
    expect(JSON.stringify([...half.log, ...rest.log])).toBe(JSON.stringify(whole.log));
  });
});

describe('fuzz: invariants after every step', () => {
  const kindsSeen = new Set<string>();
  const reactionsSeen = new Set<string>();
  const noticesSeen = new Set<string>();

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: 5 000 random events', (seed) => {
    const failures: string[] = [];
    const start = makeCoreState({}, { seed });
    const sensing = sensingTracker(start);
    const stream = new Stream(seed, 5_000);
    const from = { state: start, wakeAt: start.wakeAt, clock: Number.NEGATIVE_INFINITY };
    const run = driveFrom(
      from,
      (state) => stream.next(state),
      undefined,
      (entry, before) => {
        const { behavior } = entry.result.state;
        kindsSeen.add(behavior.kind);
        if (behavior.kind === 'react') reactionsSeen.add(behavior.reaction);
        for (const told of effectsOf(entry.result.effects, 'Notice')) noticesSeen.add(told.notice.kind);
        const problem =
          broken(entry) ??
          sensing(entry) ??
          silencedMismatch(entry, before) ??
          noticeMismatch(entry, before) ??
          welcomeMismatch(entry, before) ??
          moodMismatch(entry, before);
        if (problem !== null && failures.length < 5) failures.push(problem);
      },
    );
    expect(failures).toEqual([]);
    expect(run.log.length).toBeGreaterThan(5_000);
  });

  it('across the seeds the streams reached every state and gesture the invariants must hold in', () => {
    expect(REQUIRED_KINDS.filter((kind) => !kindsSeen.has(kind))).toEqual([]);
    expect(['petted', 'poked', 'startle'].filter((reaction) => !reactionsSeen.has(reaction))).toEqual([]);
    // Dev reactions (M4-03): every row with a body reaction of its own was entered somewhere.
    expect(Object.keys(DEV_REACTIONS).filter((key) => !reactionsSeen.has(key))).toEqual([]);
    // Dev notices (M4-04): every kind was told somewhere, so `noticeMismatch` checked each.
    const kinds = ['line', 'ci-red', 'handoff-taken', 'quote', 'notify', 'welcome'];
    expect(kinds.filter((kind) => !noticesSeen.has(kind))).toEqual([]);
  });
});
