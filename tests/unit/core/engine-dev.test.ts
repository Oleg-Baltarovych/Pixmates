// Dev signals (plan M4 Design → Core, M4-03): the `dev` event turns a Claude Code / CI / handoff / MCP signal into a
// silent reaction from `content/dev.ts` `DEV_REACTIONS` — its anim and mark, at its SPEC §4.1 priority (needs-you 90,
// done / failed 65, the rest 50), cooled down per session slot or globally (Q2), CI red once per run and green only
// after a red. While a chat is open only the mark shows and the body stays in the chat (Q3); it wakes a character
// asleep from user idle, never one asleep from a lock or suspend; hidden drops everything. Replayed with explicit
// seeds and `now` through the public `step`.
import { describe, expect, it } from 'vitest';
import { CHAT_BODY } from '../../../src/content/ai-actions.ts';
import { PENDING_MAX_AGE_MS, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { DEV_REACTIONS, DEV_SLOT_TTL_MS, DEV_SLOTS_MAX } from '../../../src/content/dev.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { priorityOf } from '../../../src/core/behavior/priorities.ts';
import type { AgentKind, DevSignal } from '../../../src/core/dev/signals.ts';
import type { CoreEvent, CoreState, Effect, EngineStep } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive, driveFrom, effectsOf, input, shownAnims, shows, type Run } from '../../fixtures/engine.ts';

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk', 'worried', 'startle'];

/** A rested state (nothing due) of a character with every anim the dev reactions use. */
const calm = (overrides: Partial<CoreState> = {}, seed = 7): CoreState =>
  makeCoreState({ wakeAt: null, ...overrides }, { seed, character: makeCharacter(ANIMS) });

const dev = (signal: DevSignal): CoreEvent => ({ type: 'dev', signal });
const agent = (kind: AgentKind, slot = 's1'): CoreEvent => dev({ source: 'agent', kind, slot });
const ci = (kind: 'running' | 'red' | 'green', runId = 1): CoreEvent => dev({ source: 'ci', kind, runId });
const notify: CoreEvent = dev({ source: 'mcp', kind: 'notify', level: 'info' });

const marks = (effects: readonly Effect[]): string[] => effectsOf(effects, 'Fx').map((fx) => fx.mark);
/** The anims shown by the step at `now` (scripted events and the ticks the driver serves at that time). */
const shownAt = (run: Run, now: number): string[] =>
  run.log.filter((entry) => entry.now === now).flatMap((entry) => shownAnims(entry.result.effects));
/** A single step's result as a run to carry on from (`driveFrom`), its clock at `now`. */
const at = (result: EngineStep, now: number): Pick<Run, 'state' | 'wakeAt' | 'clock'> => ({ ...result, clock: now });
const reactionOf = (state: CoreState): string | null =>
  state.behavior.kind === 'react' ? state.behavior.reaction : null;

describe('dev reaction → Show + Fx', () => {
  it('agent done from idle: its anim and mark for its hold, then back to rest', () => {
    const row = DEV_REACTIONS['agent.done'];
    const start = calm();
    const result = step(start, agent('done'), 2_000);
    expect(shows(result.effects)).toEqual([
      {
        type: 'Show',
        anim: row.anim,
        facing: 'front',
        playback: 'fwd',
        motion: { kind: 'still', x: start.pos.x, y: start.pos.y },
      },
    ]);
    expect(effectsOf(result.effects, 'Fx')).toEqual([{ type: 'Fx', mark: row.mark, untilMs: 2_000 + row.holdMs }]);
    expect(reactionOf(result.state)).toBe('agent.done');
    expect(result.wakeAt).toBe(2_000 + row.holdMs);
    const after = driveFrom(at(result, 2_000), [], 2_000 + row.holdMs);
    expect(after.state.behavior.kind).not.toBe('react');
  });

  it('every signal kind plays its row anim (or the mapped emotion) with its mark', () => {
    const signals: readonly [DevSignal, string][] = [
      [{ source: 'agent', kind: 'session-start', slot: 'a' }, 'agent.session-start'],
      [{ source: 'agent', kind: 'needs-you', slot: 'a' }, 'agent.needs-you'],
      [{ source: 'agent', kind: 'failed', slot: 'a' }, 'agent.failed'],
      [{ source: 'agent', kind: 'helpers-start', slot: 'a' }, 'agent.helpers-start'],
      [{ source: 'agent', kind: 'session-end', slot: 'a' }, 'agent.session-end'],
      [{ source: 'ci', kind: 'running', runId: 4 }, 'ci.running'],
      [{ source: 'ci', kind: 'red', runId: 4 }, 'ci.red'],
      [{ source: 'handoff', kind: 'taken' }, 'handoff.taken'],
      [{ source: 'mcp', kind: 'say' }, 'mcp.say'],
      [{ source: 'mcp', kind: 'notify', level: 'warn' }, 'mcp.notify'],
    ];
    for (const [signal, key] of signals) {
      const row = DEV_REACTIONS[key as keyof typeof DEV_REACTIONS];
      const result = step(calm(), dev(signal), 2_000);
      expect(shownAnims(result.effects), key).toEqual([row.anim]);
      expect(marks(result.effects), key).toEqual(row.mark === null ? [] : [row.mark]);
      expect(reactionOf(result.state), key).toBe(key);
    }
  });

  it('mcp emote maps its emotion; neutral or one the pack lacks shows the base idle', () => {
    const emote = (emotion: 'happy' | 'think' | 'worried' | 'startle' | 'neutral'): CoreEvent =>
      dev({ source: 'mcp', kind: 'emote', emotion });
    expect(shownAnims(step(calm(), emote('worried'), 2_000).effects)).toEqual(['worried']);
    expect(shownAnims(step(calm(), emote('neutral'), 2_000).effects)).toEqual(['idle_a']);
    const bare = makeCoreState({ wakeAt: null }, { character: makeCharacter(['idle_a', 'walk', 'turn']) });
    expect(shownAnims(step(bare, emote('happy'), 2_000).effects)).toEqual(['idle_a']);
    // A row anim the pack lacks falls back to the base idle too (imported packs never break).
    expect(shownAnims(step(bare, agent('done'), 2_000).effects)).toEqual(['idle_a']);
  });

  it('runs at its row priority (needs-you 90, done / failed 65, the rest 50)', () => {
    const at = (event: CoreEvent): number => priorityOf(step(calm(), event, 2_000).state.behavior);
    expect(at(agent('needs-you'))).toBe(DEV_REACTIONS['agent.needs-you'].priority);
    expect(at(agent('done'))).toBe(DEV_REACTIONS['agent.done'].priority);
    expect(at(agent('failed'))).toBe(DEV_REACTIONS['agent.failed'].priority);
    expect(at(notify)).toBe(DEV_REACTIONS['mcp.notify'].priority);
  });
});

describe('priority against current behaviours', () => {
  it('stops a walk where the walker stands now', () => {
    const run = drive(makeCoreState({}, { seed: 7, character: makeCharacter(ANIMS) }), [], 120_000);
    const walking = run.log.find((entry) => entry.result.state.behavior.kind === 'walk');
    if (walking === undefined) throw new Error('no walk');
    const { behavior } = walking.result.state;
    if (behavior.kind !== 'walk') throw new Error('unreachable');
    const result = step(walking.result.state, agent('done'), (behavior.since + behavior.until) / 2);
    expect(reactionOf(result.state)).toBe('agent.done');
    const [shown] = shows(result.effects);
    expect(shown?.motion).toEqual({ kind: 'still', x: result.state.pos.x, y: result.state.pos.y });
    expect(result.state.pos.x).not.toBe(behavior.x0);
  });

  it('needs-you and done preempt the radial menu (90, 65 > 60); a row-50 signal waits and goes stale', () => {
    const menu = step(calm(), input({ kind: 'context-menu', x: 10, y: 10 }), 1_000).state;
    expect(menu.behavior.kind).toBe('menu');
    expect(reactionOf(step(menu, agent('needs-you'), 1_500).state)).toBe('agent.needs-you');
    expect(reactionOf(step(menu, agent('done'), 1_500).state)).toBe('agent.done');
    const waiting = step(menu, notify, 1_500);
    expect(waiting.state.behavior.kind).toBe('menu');
    expect(waiting.effects).toEqual([]);
    // The menu closes after the queue age: the signal no longer plays.
    const closed = drive(waiting.state, [[1_500 + PENDING_MAX_AGE_MS + 1, { type: 'menu-closed' }]]);
    expect(closed.log.some((entry) => reactionOf(entry.result.state) === 'mcp.notify')).toBe(false);
  });

  it('a row-50 signal waits behind a cursor reaction (55) and plays when it ends; done (65) preempts one', () => {
    const poked = step(calm(), input({ kind: 'click' }), 1_000);
    expect(poked.state.behavior.kind).toBe('react');
    expect(reactionOf(step(poked.state, agent('done'), 1_100).state)).toBe('agent.done');
    const queued = step(poked.state, notify, 1_100);
    expect(reactionOf(queued.state)).toBe('poked');
    const after = driveFrom(at(queued, 1_100), [], 10_000);
    expect(after.log.some((entry) => reactionOf(entry.result.state) === 'mcp.notify')).toBe(true);
  });

  it('a cursor reaction waits behind needs-you (55 < 90) and preempts a row-50 one', () => {
    const urgent = step(calm(), agent('needs-you'), 1_000).state;
    expect(reactionOf(step(urgent, input({ kind: 'click' }), 1_100).state)).toBe('agent.needs-you');
    const low = step(calm(), notify, 1_000).state;
    expect(reactionOf(step(low, input({ kind: 'click' }), 1_100).state)).toBe('poked');
  });

  it('equal priority queues: a second session asking while the first is shown plays after it', () => {
    const row = DEV_REACTIONS['agent.needs-you'];
    const run = drive(calm(), [
      [1_000, agent('needs-you', 'a')],
      [1_500, agent('needs-you', 'b')],
    ]);
    expect(run.log.at(-1)?.result.effects).toEqual([]);
    const after = driveFrom(run, [], 1_000 + 3 * row.holdMs);
    const starts = new Set(
      [...run.log, ...after.log].flatMap(({ result: { state } }) =>
        reactionOf(state) === 'agent.needs-you' ? [state.behavior.since] : [],
      ),
    );
    expect([...starts]).toEqual([1_000, 1_000 + row.holdMs]);
  });

  it('drag beats everything: a signal during a drag waits (and is gone if the drag outlasts the queue age)', () => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 1_000).state;
    const during = step(dragged, agent('needs-you'), 1_100);
    expect(during.state.behavior.kind).toBe('drag');
    expect(shows(during.effects)).toEqual([]);
  });

  it('a switch on stage (92) holds even needs-you (90)', () => {
    const mood = { mood: 50, affinity: 0, updatedAt: 0 };
    const run = drive(calm(), [
      [1_000, { type: 'switch', to: 'pixmates.goth', mood }],
      [1_050, { type: 'character-loaded', id: 'pixmates.goth', ok: true, anims: ANIMS }],
    ]);
    const switching = run.state.behavior.kind;
    expect(['switch_out', 'switch_in']).toContain(switching);
    const result = step(run.state, agent('needs-you'), 1_060);
    expect(result.state.behavior.kind).toBe(switching);
    expect(shows(result.effects)).toEqual([]);
  });
});

describe('cooldowns (Q2)', () => {
  it('per slot: the same session cools down, another session reacts', () => {
    const { cooldownMs } = DEV_REACTIONS['agent.done'];
    const first = step(calm(), agent('done', 'a'), 1_000);
    const rested = driveFrom(at(first, 1_000), [], 20_000);
    const again = step(rested.state, agent('done', 'a'), 20_000);
    expect(again.effects).toEqual([]);
    const other = step(rested.state, agent('done', 'b'), 20_000);
    expect(reactionOf(other.state)).toBe('agent.done');
    const later = driveFrom(rested, [[1_000 + cooldownMs, agent('done', 'a')]]);
    expect(reactionOf(later.state)).toBe('agent.done');
  });

  it('global: an MCP notify cools down for every caller', () => {
    const { cooldownMs } = DEV_REACTIONS['mcp.notify'];
    const run = drive(calm(), [
      [1_000, notify],
      [1_000 + cooldownMs - 1, notify],
    ]);
    expect(shownAt(run, 1_000 + cooldownMs - 1)).not.toContain(DEV_REACTIONS['mcp.notify'].anim);
    const later = driveFrom(run, [[1_000 + cooldownMs, notify]]);
    expect(reactionOf(later.state)).toBe('mcp.notify');
  });

  it('a dequeued signal has its cooldown checked again', () => {
    // needs-you shows, a second one from the same slot queues behind it; when the first ends it is still cooling down.
    const run = drive(calm(), [
      [1_000, agent('needs-you', 'a')],
      [1_500, agent('needs-you', 'a')],
    ]);
    const after = driveFrom(run, [], 30_000);
    const starts = new Set(
      [...run.log, ...after.log].flatMap(({ result: { state } }) =>
        reactionOf(state) === 'agent.needs-you' ? [state.behavior.since] : [],
      ),
    );
    expect([...starts]).toEqual([1_000]);
  });
});

describe('slots and helpers', () => {
  it('helpers-start reacts once on 0 → 1; helpers-stop once on 1 → 0', () => {
    const { cooldownMs } = DEV_REACTIONS['agent.helpers-start'];
    const gap = cooldownMs + 1;
    const run = drive(calm(), [
      [1_000, agent('helpers-start')],
      [1_000 + gap, agent('helpers-start')],
      [1_000 + 2 * gap, agent('helpers-stop')],
      [1_000 + 3 * gap, agent('helpers-stop')],
      [1_000 + 4 * gap, agent('helpers-start')],
    ]);
    const think = DEV_REACTIONS['agent.helpers-start'].anim;
    const stop = DEV_REACTIONS['agent.helpers-stop'].anim;
    expect(shownAt(run, 1_000)).toEqual([think]);
    expect(shownAt(run, 1_000 + gap)).not.toContain(think);
    expect(shownAt(run, 1_000 + 2 * gap)).not.toContain(stop);
    expect(reactionOf(run.log.find((e) => e.now === 1_000 + 3 * gap)?.result.state ?? run.state)).toBe(
      'agent.helpers-stop',
    );
    expect(shownAt(run, 1_000 + 4 * gap)).toEqual([think]);
  });

  it('helpers are counted per slot', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-start', 'a')],
      [5_000, agent('helpers-start', 'b')],
    ]);
    expect(reactionOf(run.log.at(-1)?.result.state ?? run.state)).toBe('agent.helpers-start');
  });

  it('a slot unseen for DEV_SLOT_TTL_MS is pruned: its counter and cooldowns start over', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-start', 'a')],
      [1_000 + DEV_SLOT_TTL_MS - 1, agent('helpers-start', 'a')],
    ]);
    // Still known: 1 → 2 is no reaction (its cooldown ran out long ago).
    expect(reactionOf(run.log.at(-1)?.result.state ?? run.state)).not.toBe('agent.helpers-start');
    const pruned = driveFrom(run, [[1_000 + 2 * DEV_SLOT_TTL_MS, agent('helpers-start', 'a')]]);
    expect(reactionOf(pruned.state)).toBe('agent.helpers-start');
    expect(pruned.state.dev.slots.map((slot) => slot.id)).toEqual(['a']);
  });

  it(`keeps at most DEV_SLOTS_MAX (${String(DEV_SLOTS_MAX)}) slots: the least recently seen goes`, () => {
    const others = Array.from({ length: DEV_SLOTS_MAX }, (_, i) => `o${String(i)}`);
    const run = drive(calm(), [
      [1_000, agent('helpers-start', 'a')],
      ...others.map((slot, i): readonly [number, CoreEvent] => [2_000 + i * 100, agent('session-start', slot)]),
    ]);
    expect(run.state.dev.slots).toHaveLength(DEV_SLOTS_MAX);
    expect(run.state.dev.slots.map((slot) => slot.id)).not.toContain('a');
    // `a` was evicted, so its next helper is a 0 → 1 again.
    const back = driveFrom(run, [[60_000, agent('helpers-start', 'a')]]);
    expect(reactionOf(back.state)).toBe('agent.helpers-start');
    expect(back.state.dev.slots).toHaveLength(DEV_SLOTS_MAX);
  });

  it('session-end forgets the slot', () => {
    const run = drive(calm(), [
      [1_000, agent('session-start', 'a')],
      [2_000, agent('session-start', 'b')],
      [10_000, agent('session-end', 'a')],
    ]);
    expect(run.state.dev.slots.map((slot) => slot.id)).toEqual(['b']);
  });
});

describe('CI dedup', () => {
  it('red once per run, green only after a red', () => {
    const red = DEV_REACTIONS['ci.red'].anim;
    const green = DEV_REACTIONS['ci.green'].anim;
    const t = (i: number): number => 1_000 + i * 60_000;
    const run = drive(calm(), [
      [t(0), ci('green', 1)],
      [t(1), ci('red', 1)],
      [t(2), ci('red', 1)],
      [t(3), ci('green', 2)],
      [t(4), ci('green', 3)],
      [t(5), ci('red', 2)],
      [t(6), ci('red', 2)],
      [t(7), ci('red', 3)],
    ]);
    expect(shownAt(run, t(0))).not.toContain(green);
    expect(shownAt(run, t(1))).toEqual([red]);
    expect(shownAt(run, t(2))).toEqual([]);
    expect(shownAt(run, t(3))).toEqual([green]);
    expect(shownAt(run, t(4))).not.toContain(green);
    expect(shownAt(run, t(5))).toEqual([red]);
    expect(shownAt(run, t(6))).toEqual([]);
    expect(shownAt(run, t(7))).toEqual([red]);
  });

  it('a red already reacted to is not repeated after a green', () => {
    const run = drive(calm(), [
      [1_000, ci('red', 7)],
      [61_000, ci('green', 8)],
      [121_000, ci('red', 7)],
    ]);
    expect(shownAt(run, 121_000)).toEqual([]);
  });
});

describe('chat open (Q3): mark only, the body stays in the chat', () => {
  const opened = (): CoreState => step(calm(), { type: 'chat', op: 'open', side: 'left' }, 1_000).state;

  it('done shows its mark and no Show; the chat pose is untouched', () => {
    const row = DEV_REACTIONS['agent.done'];
    const chat = opened();
    const result = step(chat, agent('done'), 2_000);
    expect(shows(result.effects)).toEqual([]);
    expect(effectsOf(result.effects, 'Fx')).toEqual([{ type: 'Fx', mark: row.mark, untilMs: 2_000 + row.holdMs }]);
    expect(result.state.behavior).toEqual(chat.behavior);
    expect(result.state.chat).toEqual(chat.chat);
  });

  it('needs-you (90) does not take the body from the chat (62)', () => {
    const chat = opened();
    const result = step(chat, agent('needs-you'), 2_000);
    expect(result.state.behavior.kind).toBe('chat');
    expect(marks(result.effects)).toEqual([DEV_REACTIONS['agent.needs-you'].mark]);
  });

  it('a signal without a mark shows nothing; nothing waits for the chat to close', () => {
    const chat = opened();
    const result = step(chat, agent('session-start'), 2_000);
    expect(result.effects).toEqual([]);
    const closed = driveFrom(at(result, 2_000), [[2_500, { type: 'chat', op: 'close' }]], 10_000);
    expect(closed.log.some((entry) => reactionOf(entry.result.state) === 'agent.session-start')).toBe(false);
  });

  it('the mark counts as the fire: the cooldown runs after the chat closes', () => {
    const run = drive(opened(), [
      [2_000, agent('done')],
      [3_000, { type: 'chat', op: 'close' }],
      [4_000, agent('done')],
    ]);
    expect(shownAt(run, 4_000)).not.toContain(DEV_REACTIONS['agent.done'].anim);
  });

  it('while the chat body is out on a drag, still mark only', () => {
    const dragged = step(opened(), input({ kind: 'drag-start' }), 1_500).state;
    const result = step(dragged, agent('done'), 2_000);
    expect(result.state.behavior.kind).toBe('drag');
    expect(shows(result.effects)).toEqual([]);
    expect(marks(result.effects)).toEqual([DEV_REACTIONS['agent.done'].mark]);
  });

  it('the chat body anims are the chat ones still after the mark', () => {
    const chat = opened();
    const result = step(chat, agent('done'), 2_000);
    const talk = step(result.state, { type: 'turn', phase: 'thinking' }, 2_100);
    expect(shownAnims(talk.effects)).toEqual([CHAT_BODY.thinking]);
  });
});

describe('sleep, away and hidden', () => {
  const asleep = (): CoreState => step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_000).state;

  it('wakes from user-idle sleep for the reaction, then goes back to sleep', () => {
    const sleeping = asleep();
    expect(sleeping.behavior.kind).toBe('sleep');
    const row = DEV_REACTIONS['agent.done'];
    const woken = step(sleeping, agent('done'), 2_000);
    expect(reactionOf(woken.state)).toBe('agent.done');
    expect(shownAnims(woken.effects)).toEqual([row.anim]);
    const after = driveFrom(at(woken, 2_000), [], 2_000 + row.holdMs);
    expect(after.state.behavior.kind).toBe('sleep');
  });

  it.each(['lock', 'suspend'] as const)('asleep from %s: dropped, no effects, not queued', (power) => {
    const sleeping = step(calm(), { type: 'power', state: power }, 1_000).state;
    expect(sleeping.behavior.kind).toBe('sleep');
    for (const event of [agent('needs-you'), agent('done'), ci('red', 3), notify]) {
      const result = step(sleeping, event, 2_000);
      expect(result.effects).toEqual([]);
      expect(result.state.behavior).toEqual(sleeping.behavior);
    }
    const back = drive(
      step(sleeping, agent('needs-you'), 2_000).state,
      [[2_500, { type: 'power', state: 'unlock' }]],
      9_000,
    );
    expect(back.log.some((entry) => reactionOf(entry.result.state) === 'agent.needs-you')).toBe(false);
  });

  it('hidden drops everything: no Show, no mark, nothing plays once shown again', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_000).state;
    expect(hidden.behavior.kind).toBe('hidden');
    const run = drive(
      hidden,
      [
        [2_000, agent('needs-you')],
        [2_100, agent('done')],
        [2_200, ci('red', 3)],
        [2_300, notify],
        [2_400, { type: 'visibility', shown: true }],
      ],
      20_000,
    );
    const devReacted = run.log.some((entry) => {
      const reaction = reactionOf(entry.result.state);
      return reaction !== null && reaction.includes('.');
    });
    expect(devReacted).toBe(false);
    for (const entry of run.log.filter((e) => e.now < 2_400)) expect(entry.result.effects).toEqual([]);
  });

  it('hiding drops a signal already waiting in the queue', () => {
    const poked = step(calm(), input({ kind: 'click' }), 1_000).state;
    const queued = step(poked, notify, 1_100).state;
    const run = drive(
      queued,
      [
        [1_200, { type: 'visibility', shown: false }],
        [1_300, { type: 'visibility', shown: true }],
      ],
      10_000,
    );
    expect(run.log.some((entry) => reactionOf(entry.result.state) === 'mcp.notify')).toBe(false);
  });

  it('a hidden stage still records the facts: a green after a red seen while hidden reacts', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_000).state;
    const run = drive(hidden, [
      [2_000, ci('red', 9)],
      [3_000, { type: 'visibility', shown: true }],
      [70_000, ci('green', 10)],
    ]);
    expect(shownAt(run, 70_000)).toContain(DEV_REACTIONS['ci.green'].anim);
  });
});

describe('input checks', () => {
  it('refuses a broken signal with Rejected and keeps the state', () => {
    const start = calm();
    const broken: readonly DevSignal[] = [
      { source: 'agent', kind: 'done', slot: '' },
      { source: 'agent', kind: 'done', slot: 'x'.repeat(1_000) },
      { source: 'ci', kind: 'red', runId: Number.NaN },
      { source: 'ci', kind: 'red', runId: 0 },
      { source: 'ci', kind: 'red', runId: 1.5 },
      // Runtime garbage past the type (main validates with zod; the core never throws on it either).
      JSON.parse('{"source":"agent","kind":"explode","slot":"a"}') as DevSignal,
      JSON.parse('{"source":"mcp","kind":"emote","emotion":"walk"}') as DevSignal,
      JSON.parse('{"source":"mcp","kind":"notify","level":"loud"}') as DevSignal,
      JSON.parse('{"source":"nope","kind":"taken"}') as DevSignal,
    ];
    for (const signal of broken) {
      const result = step(start, dev(signal), 2_000);
      expect(result.state, JSON.stringify(signal)).toBe(start);
      expect(result.effects).toEqual([{ type: 'Rejected', event: 'dev', reason: expect.any(String) as string }]);
    }
  });
});

describe('determinism', () => {
  it('the same dev script replays to a byte-identical log', () => {
    const script: readonly (readonly [number, CoreEvent])[] = [
      [1_000, agent('session-start', 'a')],
      [4_000, agent('helpers-start', 'a')],
      [4_100, input({ kind: 'click' })],
      [4_200, notify],
      [9_000, ci('red', 5)],
      [12_000, { type: 'chat', op: 'open', side: 'right' }],
      [13_000, agent('needs-you', 'b')],
      [14_000, { type: 'chat', op: 'close' }],
      [80_000, ci('green', 6)],
      [90_000, agent('done', 'a')],
    ];
    const a = drive(calm({}, 3), script, 200_000);
    const b = drive(calm({}, 3), script, 200_000);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(b.log));
  });
});
