// Dev signals (plan M4 Design → Core, M4-03): the `dev` event turns a Claude Code / CI / handoff / MCP signal into a
// silent reaction from `content/dev.ts` `DEV_REACTIONS` — its anim and mark, at its SPEC §4.1 priority (needs-you 90,
// done / failed 65, the rest 50), cooled down per session slot or globally (Q2), CI red once per run (green-after-red
// is `ciStep`'s, end to end below). While a chat is open only the mark shows and the body stays in the chat (Q3); it wakes a character
// asleep from user idle, never one asleep from a lock or suspend; hidden drops everything. Replayed with explicit
// seeds and `now` through the public `step`.
import { describe, expect, it } from 'vitest';
import { CHAT_BODY } from '../../../src/content/ai-actions.ts';
import {
  PENDING_MAX_AGE_MS,
  PRIORITY,
  REACTION_COOLDOWN_MS,
  USER_IDLE_SLEEP_MS,
} from '../../../src/content/behavior.ts';
import {
  CI_POLL_IDLE_MS,
  DEV_PENDING_MAX_AGE_MS,
  DEV_REACTIONS,
  DEV_SLOT_TTL_MS,
  DEV_SLOTS_MAX,
} from '../../../src/content/dev.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { priorityOf } from '../../../src/core/behavior/priorities.ts';
import { CI_OFF, ciStep, type CiInput, type CiRunConclusion } from '../../../src/core/dev/ci.ts';
import { dequeueReaction } from '../../../src/core/dev/reactions.ts';
import type { AgentKind, DevSignal } from '../../../src/core/dev/signals.ts';
import type { CoreEvent, CoreState, Effect, EngineStep } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive, driveFrom, effectsOf, input, shownAnims, shows, type Run } from '../../fixtures/engine.ts';
import { runId as id } from '../../fixtures/run-id.ts';

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk', 'worried', 'startle'];

/** A rested state (nothing due) of a character with every anim the dev reactions use. */
const calm = (overrides: Partial<CoreState> = {}, seed = 7): CoreState =>
  makeCoreState({ wakeAt: null, ...overrides }, { seed, character: makeCharacter(ANIMS) });

/**
 * `calm` with these session slots already seen at 0 (no helpers, no cooldowns): a signal on them is not a first
 * sighting, so it reacts alone, without the session greeting (M4-25 finding 7).
 */
const known = (...ids: readonly string[]): CoreState => {
  const start = calm();
  return {
    ...start,
    dev: { ...start.dev, slots: ids.map((slot) => ({ id: slot, seenAt: 0, helpers: 0, firedAt: {} })) },
  };
};

const dev = (signal: DevSignal): CoreEvent => ({ type: 'dev', signal });
const agent = (kind: AgentKind, slot = 's1'): CoreEvent => dev({ source: 'agent', kind, slot });
const ci = (kind: 'running' | 'red' | 'green', runId = 1): CoreEvent => dev({ source: 'ci', kind, runId: id(runId) });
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
    const start = known('s1');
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
      [{ source: 'ci', kind: 'running', runId: id(4) }, 'ci.running'],
      [{ source: 'ci', kind: 'red', runId: id(4) }, 'ci.red'],
      [{ source: 'handoff', kind: 'taken' }, 'handoff.taken'],
      [{ source: 'mcp', kind: 'say' }, 'mcp.say'],
      [{ source: 'mcp', kind: 'notify', level: 'warn' }, 'mcp.notify'],
    ];
    for (const [signal, key] of signals) {
      const row = DEV_REACTIONS[key as keyof typeof DEV_REACTIONS];
      const result = step(known('a'), dev(signal), 2_000);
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

  const menuOpen = (): CoreState => step(calm(), input({ kind: 'context-menu', x: 10, y: 10 }), 1_000).state;

  it('needs-you and done preempt the radial menu (90, 65 > 60): the core leaves `menu`, so main closes its window', () => {
    const menu = menuOpen();
    expect(menu.behavior.kind).toBe('menu');
    for (const kind of ['needs-you', 'done', 'failed'] as const) {
      const preempted = step(menu, agent(kind), 1_500);
      expect(reactionOf(preempted.state)).toBe(`agent.${kind}`);
      // `MenuService.sync` closes the window after every dispatch once the behaviour is no longer `menu` (as for a
      // drag, hidden or a switch); the window's own late `menu-closed` is then a no-op that keeps the reaction.
      const late = step(preempted.state, { type: 'menu-closed' }, 1_600);
      expect(late.state).toBe(preempted.state);
      expect(late.effects).toEqual([]);
    }
  });

  it('a row-50 signal waits behind the menu: it plays on close up to DEV_PENDING_MAX_AGE_MS, not after', () => {
    const waiting = step(menuOpen(), notify, 1_500);
    expect(waiting.state.behavior.kind).toBe('menu');
    // The notice is told when the signal arrives (M4-04); only the body waits.
    expect(waiting.effects).toEqual([{ type: 'Notice', notice: { kind: 'notify', level: 'info' } }]);
    const atEdge = step(waiting.state, { type: 'menu-closed' }, 1_500 + DEV_PENDING_MAX_AGE_MS);
    expect(reactionOf(atEdge.state)).toBe('mcp.notify');
    const stale = step(waiting.state, { type: 'menu-closed' }, 1_500 + DEV_PENDING_MAX_AGE_MS + 1);
    expect(reactionOf(stale.state)).toBeNull();
    expect(stale.state.dev.pending).toEqual([]);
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

  it("equal priority queues: a second session failing while the first session's done shows plays after it", () => {
    const row = DEV_REACTIONS['agent.done'];
    const run = drive(known('a', 'b'), [
      [1_000, agent('done', 'a')],
      [1_500, agent('failed', 'b')],
    ]);
    expect(shows(run.log.at(-1)?.result.effects ?? [])).toEqual([]);
    const after = driveFrom(run, [], 1_000 + 3 * row.holdMs);
    const starts = [...run.log, ...after.log].flatMap(({ result: { state } }) =>
      state.behavior.kind === 'react' ? [`${state.behavior.reaction}@${String(state.behavior.since)}`] : [],
    );
    expect([...new Set(starts)]).toEqual(['agent.done@1000', `agent.failed@${String(1_000 + row.holdMs)}`]);
  });

  it('drag beats everything: needs-you during a drag longer than the cursor queue age still plays after it', () => {
    const dragged = step(known('s1'), input({ kind: 'drag-start' }), 1_000).state;
    const during = step(dragged, agent('needs-you'), 1_100);
    expect(during.state.behavior.kind).toBe('drag');
    expect(shows(during.effects)).toEqual([]);
    expect(during.state.dev.pending).toHaveLength(1);
    const dropAt = 1_100 + PENDING_MAX_AGE_MS + 2_000;
    const after = driveFrom(at(during, 1_100), [[dropAt, input({ kind: 'drag-end', x: 0, y: 0, vx: 0, vy: 0 })]]);
    const settled = driveFrom(after, [], dropAt + 10_000);
    expect([...after.log, ...settled.log].some((entry) => reactionOf(entry.result.state) === 'agent.needs-you')).toBe(
      true,
    );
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

  it('a slot row keeps its global floor across slots: another session reacts only after globalFloorMs', () => {
    for (const key of ['agent.needs-you', 'agent.done', 'agent.failed', 'agent.helpers-start'] as const) {
      const { globalFloorMs } = DEV_REACTIONS[key];
      const kind = key.slice('agent.'.length) as AgentKind;
      const first = step(known('a', 'b', 'c'), agent(kind, 'a'), 1_000);
      const rested = driveFrom(at(first, 1_000), [], 1_000 + globalFloorMs - 1);
      const early = step(rested.state, agent(kind, 'b'), 1_000 + globalFloorMs - 1);
      expect(reactionOf(early.state), key).not.toBe(key);
      const onTime = step(rested.state, agent(kind, 'c'), 1_000 + globalFloorMs);
      expect(reactionOf(onTime.state), key).toBe(key);
    }
  });

  it('rotating session ids: 30 failed hooks in a minute give at most ceil(60 s / floor) reactions and mood moves', () => {
    const { globalFloorMs } = DEV_REACTIONS['agent.failed'];
    const minute = 60_000;
    const t0 = 1_000;
    const gap = minute / 30;
    const run = drive(
      calm(),
      Array.from({ length: 30 }, (_, i): readonly [number, CoreEvent] => [
        t0 + i * gap,
        agent('failed', `r${String(i)}`),
      ]),
      t0 + minute,
    );
    const starts = new Set(
      run.log.flatMap(({ result: { state } }) =>
        reactionOf(state) === 'agent.failed' && state.behavior.kind === 'react' ? [state.behavior.since] : [],
      ),
    );
    const moods = run.log.flatMap((entry) => effectsOf(entry.result.effects, 'PersistMood'));
    const cap = Math.ceil(minute / globalFloorMs);
    expect(starts.size).toBeGreaterThan(0);
    expect(starts.size).toBeLessThanOrEqual(cap);
    // Mood moves only with a shown reaction (M4-04), so it is capped the same way.
    expect(moods).toHaveLength(starts.size);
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

  it('a dequeued signal has its cooldown checked again (stamped while it waited)', () => {
    // notify queues behind a poke (50 < 55); a chat opens over the poke, a second notify shows its mark only and stamps
    // the global cooldown; when the chat closes the waiting one is fresh but cooling down: dropped, never played.
    const run = drive(calm(), [
      [1_000, input({ kind: 'click' })],
      [1_100, notify],
      [1_200, { type: 'chat', op: 'open', side: 'left' }],
      [1_300, notify],
      [1_400, { type: 'chat', op: 'close' }],
    ]);
    const queued = run.log.find((entry) => entry.now === 1_100)?.result.state;
    expect(queued?.dev.pending.map((entry) => entry.queuedAt)).toEqual([1_100]);
    expect(marks(run.log.find((entry) => entry.now === 1_300)?.result.effects ?? [])).toEqual([
      DEV_REACTIONS['mcp.notify'].mark,
    ]);
    const after = driveFrom(run, [], 10_000);
    expect([...run.log, ...after.log].some((entry) => reactionOf(entry.result.state) === 'mcp.notify')).toBe(false);
    expect(after.state.dev.pending).toEqual([]);
  });

  it('session start / end cool down globally: a burst of sessions gives one reaction', () => {
    for (const kind of ['session-start', 'session-end'] as const) {
      const key = `agent.${kind}` as const;
      const { cooldownMs, holdMs } = DEV_REACTIONS[key];
      const t0 = 1_000;
      const run = drive(calm(), [
        [t0, agent(kind, 'a')],
        [t0 + holdMs + 100, agent(kind, 'b')],
        [t0 + holdMs + 200, agent(kind, 'c')],
      ]);
      const starts = run.log.flatMap(({ result: { state } }) =>
        reactionOf(state) === key && state.behavior.kind === 'react' ? [state.behavior.since] : [],
      );
      expect(new Set(starts), kind).toEqual(new Set([t0]));
      const later = driveFrom(run, [[t0 + cooldownMs, agent(kind, 'd')]]);
      expect(reactionOf(later.state), kind).toBe(key);
    }
  });
});

describe('slots and helpers', () => {
  it('helpers-start reacts once on 0 → 1; helpers-stop only counts down, never reacts', () => {
    const { cooldownMs } = DEV_REACTIONS['agent.helpers-start'];
    const gap = cooldownMs + 1;
    const run = drive(known('s1'), [
      [1_000, agent('helpers-start')],
      [1_000 + gap, agent('helpers-start')],
      [1_000 + 2 * gap, agent('helpers-stop')],
      [1_000 + 3 * gap, agent('helpers-stop')],
      [1_000 + 4 * gap, agent('helpers-start')],
    ]);
    const think = DEV_REACTIONS['agent.helpers-start'].anim;
    expect(shownAt(run, 1_000)).toEqual([think]);
    expect(shownAt(run, 1_000 + gap)).not.toContain(think);
    for (const i of [2, 3]) {
      const entry = run.log.find((e) => e.now === 1_000 + i * gap && e.event.type === 'dev');
      expect(entry?.result.effects, `stop ${String(i)}`).toEqual([]);
      expect(entry?.result.state.behavior.kind, `stop ${String(i)}`).not.toBe('react');
    }
    expect(run.log.find((e) => e.now === 1_000 + 3 * gap)?.result.state.dev.slots[0]?.helpers).toBe(0);
    // Counted down to 0, so the next start is a 0 → 1 again.
    expect(shownAt(run, 1_000 + 4 * gap)).toEqual([think]);
  });

  it('helpers are counted per slot', () => {
    const run = drive(known('a', 'b'), [
      [1_000, agent('helpers-start', 'a')],
      [1_000 + DEV_REACTIONS['agent.helpers-start'].globalFloorMs, agent('helpers-start', 'b')],
    ]);
    expect(reactionOf(run.log.at(-1)?.result.state ?? run.state)).toBe('agent.helpers-start');
  });

  it('a slot unseen for DEV_SLOT_TTL_MS is pruned: its counter and cooldowns start over', () => {
    const run = drive(known('a'), [
      [1_000, agent('helpers-start', 'a')],
      [1_000 + DEV_SLOT_TTL_MS - 1, agent('helpers-start', 'a')],
    ]);
    // Still known: 1 → 2 is no reaction (its cooldown ran out long ago).
    expect(reactionOf(run.log.at(-1)?.result.state ?? run.state)).not.toBe('agent.helpers-start');
    // Pruned: a first sighting again, so the session greeting plays first and the 0 → 1 helper start after it.
    const t = 1_000 + 2 * DEV_SLOT_TTL_MS;
    const pruned = driveFrom(run, [[t, agent('helpers-start', 'a')]], t + DEV_REACTIONS['agent.session-start'].holdMs);
    expect(pruned.log.map((e) => reactionOf(e.result.state))).toContain('agent.helpers-start');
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

// M4-25 finding 7: Claude Code runs no http `SessionStart` hook, so the first hook of a new session slot is its start.
describe('a new session greets on its first hook', () => {
  const greet = DEV_REACTIONS['agent.session-start'];
  /** The distinct start times of the greeting reaction in a run. */
  const greetsAt = (run: Run): number[] => [
    ...new Set(
      run.log.flatMap(({ result: { state } }) =>
        reactionOf(state) === 'agent.session-start' && state.behavior.kind === 'react' ? [state.behavior.since] : [],
      ),
    ),
  ];

  it('a first hook at or below the greeting priority plays the wave first, its own reaction after it', () => {
    expect(DEV_REACTIONS['agent.helpers-start'].priority).toBeLessThanOrEqual(greet.priority);
    const first = step(calm(), agent('helpers-start', 'a'), 1_000);
    expect(reactionOf(first.state)).toBe('agent.session-start');
    expect(shownAnims(first.effects)).toEqual([greet.anim]);
    expect(first.state.dev.slots.map((slot) => [slot.id, slot.helpers])).toEqual([['a', 1]]);
    const after = driveFrom(at(first, 1_000), [], 1_000 + greet.holdMs);
    expect(after.log.some((e) => reactionOf(e.result.state) === 'agent.helpers-start')).toBe(true);
  });

  it('a fact-only first hook (helpers-stop) still greets', () => {
    const first = step(calm(), agent('helpers-stop', 'a'), 1_000);
    expect(reactionOf(first.state)).toBe('agent.session-start');
    expect(shownAnims(first.effects)).toEqual([greet.anim]);
  });

  /** The distinct reactions a run showed, in the order they started. */
  const reactionsIn = (run: Run): string[] => {
    const out: string[] = [];
    let last: string | null = null;
    for (const { result } of run.log) {
      const now = reactionOf(result.state);
      const since = result.state.behavior.kind === 'react' ? result.state.behavior.since : null;
      const tag = now === null ? null : `${now}@${String(since)}`;
      if (now !== null && tag !== last) out.push(now);
      last = tag;
    }
    return out;
  };

  it('a first hook that outranks the greeting plays first; the wave follows right after it', () => {
    for (const kind of ['needs-you', 'done', 'failed'] as const) {
      const own = DEV_REACTIONS[`agent.${kind}`];
      expect(own.priority, kind).toBeGreaterThan(greet.priority);
      const run = drive(calm(), [[1_000, agent(kind, 'a')]], 1_000 + 60_000);
      expect(reactionOf(run.log[0]?.result.state ?? run.state), kind).toBe(`agent.${kind}`);
      expect(reactionsIn(run), kind).toEqual([`agent.${kind}`, 'agent.session-start']);
      expect(greetsAt(run), kind).toEqual([1_000 + own.holdMs]);
    }
  });

  it('needs-you first, then done: the wave plays once, between them as the queue orders it', () => {
    const needs = DEV_REACTIONS['agent.needs-you'];
    const run = drive(
      calm(),
      [
        [1_000, agent('needs-you', 'a')],
        [1_000 + needs.holdMs + greet.holdMs + 500, agent('done', 'a')],
      ],
      1_000 + 60_000,
    );
    expect(reactionsIn(run)).toEqual(['agent.needs-you', 'agent.session-start', 'agent.done']);
  });

  it('done first, then needs-you while the done shows: needs-you preempts, the wave still plays once after', () => {
    const run = drive(
      calm(),
      [
        [1_000, agent('done', 'a')],
        [1_500, agent('needs-you', 'a')],
      ],
      1_000 + 60_000,
    );
    const shown = reactionsIn(run);
    expect(shown.slice(0, 2)).toEqual(['agent.done', 'agent.needs-you']);
    expect(shown.filter((key) => key === 'agent.session-start')).toHaveLength(1);
    expect(shown.at(-1)).toBe('agent.session-start');
  });

  it('an outranking first hook followed quickly by more hooks (this and other new sessions) greets once', () => {
    const run = drive(
      calm(),
      [
        [1_000, agent('needs-you', 'a')],
        [1_200, agent('helpers-start', 'a')],
        [1_400, agent('failed', 'b')],
        [1_600, agent('helpers-stop', 'c')],
        [1_800, agent('done', 'a')],
      ],
      1_000 + 120_000,
    );
    expect(greetsAt(run)).toHaveLength(1);
  });

  it('an outranking first hook that wakes a user-idle sleeper does not bring the wave along', () => {
    const sleeping = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_000).state;
    const run = driveFrom(
      { state: sleeping, wakeAt: sleeping.wakeAt, clock: 1_000 },
      [[2_000, agent('needs-you', 'a')]],
      60_000,
    );
    expect(reactionsIn(run)).toEqual(['agent.needs-you']);
  });

  it('an explicit session-start greets once; the hooks after it in that slot do not greet again', () => {
    const run = drive(calm(), [
      [1_000, agent('session-start', 'a')],
      [1_000 + greet.holdMs + 100, agent('helpers-start', 'a')],
    ]);
    expect(greetsAt(run)).toEqual([1_000]);
    expect(reactionOf(run.state)).toBe('agent.helpers-start');
  });

  // Plan M4b criterion 6 (D-60, ADR 021 §4): the plugin sends a real `SessionStart`, then the session's `Stop` (done)
  // in the same slot — whether the stop comes after the wave or cuts into it, the session greets exactly once.
  it('a plugin session (session-start, then stop) greets exactly once', () => {
    for (const stopAt of [1_000 + greet.holdMs + 100, 1_500]) {
      const run = drive(
        calm(),
        [
          [1_000, agent('session-start', 's1')],
          [stopAt, agent('done', 's1')],
        ],
        1_000 + 60_000,
      );
      expect(greetsAt(run), String(stopAt)).toEqual([1_000]);
      expect(reactionsIn(run), String(stopAt)).toEqual(['agent.session-start', 'agent.done']);
    }
  });

  it('only the first sighting greets: a known slot never does, even after the greeting cooled down', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-stop', 'a')],
      [1_000 + greet.cooldownMs + 1, agent('helpers-stop', 'a')],
    ]);
    expect(greetsAt(run)).toEqual([1_000]);
  });

  it('keeps the global greeting cooldown: new sessions within it, a re-created slot or restart-like bursts do not wave again', () => {
    const t0 = 1_000;
    const run = drive(calm(), [
      [t0, agent('helpers-stop', 'a')],
      [t0 + greet.holdMs + 100, agent('helpers-stop', 'b')],
      [t0 + greet.holdMs + 200, agent('session-start', 'c')],
      [t0 + greet.holdMs + 300, agent('session-end', 'a')],
      [t0 + greet.holdMs + 400, agent('helpers-stop', 'a')],
    ]);
    expect(greetsAt(run)).toEqual([t0]);
    const later = driveFrom(run, [[t0 + greet.cooldownMs, agent('helpers-stop', 'd')]]);
    expect(reactionOf(later.state)).toBe('agent.session-start');
  });

  it('a slot pruned after DEV_SLOT_TTL_MS greets again when seen (the cooldown long over)', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-stop', 'a')],
      [1_000 + DEV_SLOT_TTL_MS + 1, agent('helpers-stop', 'a')],
    ]);
    expect(greetsAt(run)).toEqual([1_000, 1_000 + DEV_SLOT_TTL_MS + 1]);
  });

  it('a first session-end does not greet', () => {
    const run = drive(calm(), [[1_000, agent('session-end', 'a')]]);
    expect(greetsAt(run)).toEqual([]);
    expect(reactionOf(run.log[0]?.result.state ?? run.state)).toBe('agent.session-end');
  });

  it('the greeting keeps its own rules: it does not wake a user-idle sleeper, yet the first hook claims the slot', () => {
    const sleeping = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_000).state;
    const result = step(sleeping, agent('helpers-stop', 'a'), 2_000);
    expect(result.effects).toEqual([]);
    expect(result.state.dev.slots.map((slot) => slot.id)).toEqual(['a']);
    // Awake again: `a` is known (no greeting), while a new session greets — the dropped wave stamped no cooldown.
    const awake = step(result.state, { type: 'user-idle', idleMs: 0 }, 3_000);
    const run = driveFrom(at(awake, 3_000), [
      [4_000, agent('helpers-stop', 'a')],
      [5_000, agent('helpers-stop', 'b')],
    ]);
    expect(greetsAt(run)).toEqual([5_000]);
  });

  it('an evicted slot (past DEV_SLOTS_MAX) greets again once the greeting has cooled down', () => {
    const others = Array.from({ length: DEV_SLOTS_MAX }, (_, i) => `o${String(i)}`);
    const run = drive(calm(), [
      [1_000, agent('helpers-stop', 'a')],
      ...others.map((slot, i): readonly [number, CoreEvent] => [5_000 + i * 100, agent('helpers-stop', slot)]),
    ]);
    expect(greetsAt(run)).toEqual([1_000]);
    expect(run.state.dev.slots.map((slot) => slot.id)).not.toContain('a');
    const back = driveFrom(run, [[1_000 + greet.cooldownMs, agent('helpers-stop', 'a')]]);
    expect(greetsAt(back)).toEqual([1_000 + greet.cooldownMs]);
  });

  it.each([
    ['hidden', { type: 'visibility', shown: false }, { type: 'visibility', shown: true }],
    ['away', { type: 'power', state: 'lock' }, { type: 'power', state: 'unlock' }],
  ] as const)('a first hook while %s records the slot: no greeting then, none for it on return', (_name, off, on) => {
    const gone = step(calm(), off, 1_000).state;
    const during = step(gone, agent('helpers-stop', 'a'), 2_000);
    expect(during.effects).toEqual([]);
    expect(during.state.dev.slots.map((slot) => slot.id)).toEqual(['a']);
    const run = driveFrom(at(during, 2_000), [
      [3_000, on],
      [3_000 + greet.cooldownMs, agent('helpers-stop', 'a')],
      [3_000 + greet.cooldownMs + greet.holdMs + 100, agent('helpers-stop', 'b')],
    ]);
    // `a` was seen while hidden / away, so it never greets; a new session after the return does.
    expect(greetsAt(run)).toEqual([3_000 + greet.cooldownMs + greet.holdMs + 100]);
  });
});

describe('CI dedup', () => {
  it('red once per run; every green ciStep sends plays (it sends one only after a red)', () => {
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
    expect(shownAt(run, t(0))).toEqual([green]);
    expect(shownAt(run, t(1))).toEqual([red]);
    expect(shownAt(run, t(2))).toEqual([]);
    expect(shownAt(run, t(3))).toEqual([green]);
    expect(shownAt(run, t(4))).toEqual([green]);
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

describe('CI end to end: ciStep signals through step', () => {
  const MAIN = 'main';
  const OLD_MS = 100 * CI_POLL_IDLE_MS;
  const done = (id: number, conclusion: CiRunConclusion, branch = MAIN): CiInput => ({
    kind: 'run',
    branch,
    // Created long before the enable (older than the whole replay): a first look stays a silent baseline.
    row: { id, branch, status: 'completed', conclusion, ageMs: OLD_MS },
  });
  const t = (i: number): number => 1_000 + i * CI_POLL_IDLE_MS;

  /** Polls `inputs` through `ciStep` at `t(i)` and drives every signal it sends into the engine. */
  function polls(inputs: readonly CiInput[]): Run {
    let tracker = ciStep(CI_OFF, { kind: 'enable' }, 0).state;
    const script: [number, CoreEvent][] = [];
    inputs.forEach((poll, i) => {
      const result = ciStep(tracker, poll, t(i));
      tracker = result.state;
      if (result.signal !== null) script.push([t(i), dev(result.signal)]);
    });
    return drive(calm(), script);
  }
  const noticesAt = (run: Run, now: number): unknown[] =>
    run.log
      .filter((entry) => entry.now === now)
      .flatMap((entry) => effectsOf(entry.result.effects, 'Notice').map((e) => e.notice));

  it('a green after a red seen at the baseline plays its reaction and the ciGreen line', () => {
    const run = polls([done(10, 'failure'), done(11, 'success')]);
    expect(shownAt(run, t(1))).toEqual([DEV_REACTIONS['ci.green'].anim]);
    expect(noticesAt(run, t(1))).toEqual([{ kind: 'line', moment: 'ciGreen' }]);
  });

  it('a branch round-trip baseline: the old red is not told again, the green after it plays', () => {
    const run = polls([done(10, 'failure'), done(20, 'failure', 'feat/x'), done(10, 'failure'), done(11, 'success')]);
    expect(run.log.flatMap((entry) => shownAnims(entry.result.effects))).toEqual([DEV_REACTIONS['ci.green'].anim]);
    expect(noticesAt(run, t(3))).toEqual([{ kind: 'line', moment: 'ciGreen' }]);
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

  it('a chat opened during a reaction above it (65 / 90) takes the body at once; the mark plays out', () => {
    for (const kind of ['done', 'needs-you'] as const) {
      const reacting = step(calm(), agent(kind), 2_000);
      expect(reactionOf(reacting.state)).toBe(`agent.${kind}`);
      const result = step(reacting.state, { type: 'chat', op: 'open', side: 'left' }, 2_500);
      expect(result.state.behavior.kind, kind).toBe('chat');
      expect(shownAnims(result.effects)).toEqual(
        shownAnims(step(calm(), { type: 'chat', op: 'open', side: 'left' }, 2_500).effects),
      );
      expect(marks(result.effects)).toEqual([]);
    }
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

  it('low-value rows (session start / end, CI running) never wake a user-idle sleeper and are not queued', () => {
    const sleeping = asleep();
    for (const event of [agent('session-start'), agent('session-end'), ci('running', 3)]) {
      const result = step(sleeping, event, 2_000);
      expect(result.effects).toEqual([]);
      expect(result.state.behavior).toEqual(sleeping.behavior);
      expect(result.state.dev.pending).toEqual([]);
    }
  });

  it('needs-you, failed, CI red, handoff and MCP rows wake a user-idle sleeper', () => {
    for (const event of [
      agent('needs-you'),
      agent('failed'),
      ci('red', 3),
      dev({ source: 'handoff', kind: 'taken' }),
      notify,
    ]) {
      expect(step(asleep(), event, 2_000).state.behavior.kind).toBe('react');
    }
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
      { source: 'ci', kind: 'red', runId: id(Number.NaN) },
      { source: 'ci', kind: 'red', runId: id(0) },
      { source: 'ci', kind: 'red', runId: id(1.5) },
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

describe('dequeueReaction: the cursor and dev queues merged', () => {
  const LIMITS = { maxAgeMs: PENDING_MAX_AGE_MS, cooldownMs: REACTION_COOLDOWN_MS } as const;
  const needsYou: DevSignal = { source: 'agent', kind: 'needs-you', slot: 'a' };
  const notifySignal: DevSignal = { source: 'mcp', kind: 'notify', level: 'info' };
  const saySignal: DevSignal = { source: 'mcp', kind: 'say' };
  const queued = (poked: number | null, devQueue: readonly (readonly [DevSignal, number])[]): CoreState => {
    const base = calm();
    return {
      ...base,
      throttle: { ...base.throttle, pending: poked === null ? {} : { poked } },
      dev: { ...base.dev, pending: devQueue.map(([signal, queuedAt]) => ({ signal, queuedAt })) },
    };
  };

  it('a dev entry above the cursor priority goes first, though newer; the cursor entry stays at its own time', () => {
    expect(DEV_REACTIONS['agent.needs-you'].priority).toBeGreaterThan(PRIORITY.cursor);
    const { next, state } = dequeueReaction(queued(1_000, [[needsYou, 1_500]]), 2_000, LIMITS);
    expect(next).toEqual({ kind: 'dev', signal: needsYou, key: 'agent.needs-you' });
    expect(state.throttle.pending).toEqual({ poked: 1_000 });
    expect(state.dev.pending).toEqual([]);
  });

  it('a row-50 dev entry loses to a cursor entry (55), though older; it stays queued', () => {
    expect(DEV_REACTIONS['mcp.notify'].priority).toBeLessThan(PRIORITY.cursor);
    const { next, state } = dequeueReaction(queued(1_500, [[notifySignal, 1_000]]), 2_000, LIMITS);
    expect(next).toEqual({ kind: 'cursor', reaction: 'poked' });
    expect(state.throttle.pending).toEqual({});
    expect(state.dev.pending).toEqual([{ signal: notifySignal, queuedAt: 1_000 }]);
  });

  it('a priority tie goes to the older entry', () => {
    expect(DEV_REACTIONS['mcp.say'].priority).toBe(DEV_REACTIONS['mcp.notify'].priority);
    const { next, state } = dequeueReaction(
      queued(null, [
        [notifySignal, 1_000],
        [saySignal, 1_200],
      ]),
      2_000,
      LIMITS,
    );
    expect(next).toEqual({ kind: 'dev', signal: notifySignal, key: 'mcp.notify' });
    expect(state.dev.pending).toEqual([{ signal: saySignal, queuedAt: 1_200 }]);
  });

  it('dev entries keep DEV_PENDING_MAX_AGE_MS, longer than the cursor queue age', () => {
    expect(DEV_PENDING_MAX_AGE_MS).toBeGreaterThan(PENDING_MAX_AGE_MS);
    const start = queued(null, [[needsYou, 1_000]]);
    expect(dequeueReaction(start, 1_000 + DEV_PENDING_MAX_AGE_MS, LIMITS).next).toEqual({
      kind: 'dev',
      signal: needsYou,
      key: 'agent.needs-you',
    });
    const stale = dequeueReaction(start, 1_000 + DEV_PENDING_MAX_AGE_MS + 1, LIMITS);
    expect(stale.next).toBeNull();
    expect(stale.state.dev.pending).toEqual([]);
  });
});
