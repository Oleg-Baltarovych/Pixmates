// Dev notices and mood (plan M4 Design → Core, M4-04): a dev signal whose row has a line moment, an MCP `say` /
// `notify`, a red CI and a taken handoff ask main for a `Notice` (main fills the text). The core decides whether:
// character lines (line moments, CI red, handoff taken) keep the global 10-min line gap and quiet hours (SPEC §4.1);
// agent quotes and notifications keep quiet hours only (Q9), whatever the body's cooldown; hidden / away tell nothing.
// Agent done / failed and CI green / red move mood by `DEV_MOOD` (Q8, SPEC §4.5) when the reaction is not dropped.
// Replayed with explicit seeds and `now` through the public `step`.
import { describe, expect, it } from 'vitest';
import { THROTTLE, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { DEV_MOOD, DEV_REACTIONS } from '../../../src/content/dev.ts';
import { MOOD_RANGE } from '../../../src/content/mood.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { AgentKind, DevSignal } from '../../../src/core/dev/signals.ts';
import { moodAt } from '../../../src/core/mood.ts';
import type { CoreEvent, CoreState, Effect, EngineStep } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive, driveFrom, effectsOf, input, shownAnims, type Run } from '../../fixtures/engine.ts';
import { runId as id } from '../../fixtures/run-id.ts';

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk', 'worried', 'startle'];
const GAP = THROTTLE.lineGapMs;

const calm = (overrides: Partial<CoreState> = {}, seed = 7): CoreState =>
  makeCoreState({ wakeAt: null, ...overrides }, { seed, character: makeCharacter(ANIMS) });

const dev = (signal: DevSignal): CoreEvent => ({ type: 'dev', signal });
const agent = (kind: AgentKind, slot = 's1'): CoreEvent => dev({ source: 'agent', kind, slot });
const ci = (kind: 'running' | 'red' | 'green', runId = 1): CoreEvent => dev({ source: 'ci', kind, runId: id(runId) });
const say: CoreEvent = dev({ source: 'mcp', kind: 'say' });
const notifyWarn: CoreEvent = dev({ source: 'mcp', kind: 'notify', level: 'warn' });
const taken: CoreEvent = dev({ source: 'handoff', kind: 'taken' });

const notices = (effects: readonly Effect[]): unknown[] => effectsOf(effects, 'Notice').map((e) => e.notice);
/** Notices of the steps at `now` (the scripted event and any ticks served then). */
const noticesAt = (run: Run, now: number): unknown[] =>
  run.log.filter((entry) => entry.now === now).flatMap((entry) => notices(entry.result.effects));
const moodsOf = (result: EngineStep): number[] => effectsOf(result.effects, 'PersistMood').map((e) => e.mood.mood);
/** A single step's result as a run to carry on from (`driveFrom`), its clock at `now`. */
const at = (result: EngineStep, now: number): Pick<Run, 'state' | 'wakeAt' | 'clock'> => ({ ...result, clock: now });

describe('which signal asks for which notice', () => {
  it('helpers, CI green, CI red, handoff taken, MCP say and notify each ask for their own kind', () => {
    expect(notices(step(calm(), agent('helpers-start'), 2_000).effects)).toEqual([{ kind: 'line', moment: 'helpers' }]);
    expect(notices(step(calm(), ci('red', 42), 2_000).effects)).toEqual([{ kind: 'ci-red', runId: 42 }]);
    expect(notices(step(calm(), taken, 2_000).effects)).toEqual([{ kind: 'handoff-taken' }]);
    expect(notices(step(calm(), say, 2_000).effects)).toEqual([{ kind: 'quote' }]);
    expect(notices(step(calm(), notifyWarn, 2_000).effects)).toEqual([{ kind: 'notify', level: 'warn' }]);
    const red = step(calm(), ci('red', 42), 2_000).state;
    expect(notices(step(red, ci('green', 43), 2_000 + GAP).effects)).toEqual([{ kind: 'line', moment: 'ciGreen' }]);
  });

  it('rows without a line moment and MCP emote tell nothing', () => {
    for (const event of [
      agent('session-start'),
      agent('needs-you'),
      agent('done'),
      agent('failed'),
      agent('session-end'),
      ci('running'),
      dev({ source: 'mcp', kind: 'emote', emotion: 'happy' }),
    ]) {
      expect(notices(step(calm(), event, 2_000).effects)).toEqual([]);
    }
  });

  it('every row with a line moment asks for a notice from a calm state', () => {
    const withLine = Object.entries(DEV_REACTIONS).filter(([, row]) => row.line !== null);
    expect(withLine.map(([key]) => key).sort()).toEqual(['agent.helpers-start', 'ci.green', 'ci.red', 'handoff.taken']);
  });
});

describe('character lines: the global line gap (SPEC §4.1)', () => {
  it('a character line stamps the gap; the next one inside it is dropped, the body still reacts', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-start')],
      [1_000 + GAP - 1, taken],
    ]);
    expect(noticesAt(run, 1_000)).toEqual([{ kind: 'line', moment: 'helpers' }]);
    expect(noticesAt(run, 1_000 + GAP - 1)).toEqual([]);
    const anim = DEV_REACTIONS['handoff.taken'].anim;
    expect(run.log.some((e) => e.now === 1_000 + GAP - 1 && shownAnims(e.result.effects).includes(anim))).toBe(true);
    expect(run.state.throttle.lastLineAt).toBe(1_000);
  });

  it('D-51: CI red is exempt from the gap — told inside it, and it re-stamps the gap for the lines after it', () => {
    expect(DEV_REACTIONS['ci.red'].gapExempt).toBe(true);
    const run = drive(calm(), [
      [1_000, agent('helpers-start')],
      [1_000 + GAP - 1, ci('red', 5)],
      [1_000 + GAP + 1, taken],
    ]);
    expect(noticesAt(run, 1_000 + GAP - 1)).toEqual([{ kind: 'ci-red', runId: 5 }]);
    expect(noticesAt(run, 1_000 + GAP + 1)).toEqual([]);
    expect(run.state.throttle.lastLineAt).toBe(1_000 + GAP - 1);
  });

  it('D-51: only CI red is gap-exempt', () => {
    const exempt = Object.entries(DEV_REACTIONS).filter(([, row]) => row.gapExempt);
    expect(exempt.map(([key]) => key)).toEqual(['ci.red']);
  });

  it('after the gap the next character line is told and re-stamps it', () => {
    const run = drive(calm(), [
      [1_000, taken],
      [1_000 + GAP, ci('red', 5)],
    ]);
    expect(noticesAt(run, 1_000 + GAP)).toEqual([{ kind: 'ci-red', runId: 5 }]);
    expect(run.state.throttle.lastLineAt).toBe(1_000 + GAP);
  });

  it('a red run told once is never told again, even after the gap', () => {
    const run = drive(calm(), [
      [1_000, ci('red', 5)],
      [1_000 + 2 * GAP, ci('red', 5)],
    ]);
    expect(noticesAt(run, 1_000 + 2 * GAP)).toEqual([]);
  });

  it('a line dropped by the gap is not retried later', () => {
    const run = drive(calm(), [
      [1_000, taken],
      [2_000, ci('red', 5)],
    ]);
    const later = run.log.filter((e) => e.now > 2_000).flatMap((e) => notices(e.result.effects));
    expect(later).toEqual([]);
  });
});

describe('agent quotes and notifications (Q9): no line gap, body cooldown ignored', () => {
  it('a quote right after a character line is told and does not stamp the gap', () => {
    const run = drive(calm(), [
      [1_000, agent('helpers-start')],
      [2_000, say],
      [3_000, notifyWarn],
    ]);
    expect(noticesAt(run, 2_000)).toEqual([{ kind: 'quote' }]);
    expect(noticesAt(run, 3_000)).toEqual([{ kind: 'notify', level: 'warn' }]);
    expect(run.state.throttle.lastLineAt).toBe(1_000);
  });

  it('a second say inside the body cooldown: no talk anim, the quote still shows', () => {
    const { cooldownMs } = DEV_REACTIONS['mcp.say'];
    const first = step(calm(), say, 1_000);
    const second = step(first.state, say, 1_000 + cooldownMs - 1);
    expect(shownAnims(second.effects)).not.toContain(DEV_REACTIONS['mcp.say'].anim);
    expect(notices(second.effects)).toEqual([{ kind: 'quote' }]);
  });
});

describe('chat open, sleep, hidden, away', () => {
  const opened = (): CoreState => step(calm(), { type: 'chat', op: 'open', side: 'left' }, 1_000).state;

  it('with a chat open the notice is still asked for (main writes it into the chat)', () => {
    expect(notices(step(opened(), agent('helpers-start'), 2_000).effects)).toEqual([
      { kind: 'line', moment: 'helpers' },
    ]);
    expect(notices(step(opened(), say, 2_000).effects)).toEqual([{ kind: 'quote' }]);
  });

  it('a user-idle sleeper woken for the reaction also tells its notice', () => {
    const sleeping = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_000).state;
    expect(sleeping.behavior.kind).toBe('sleep');
    expect(notices(step(sleeping, ci('red', 9), 2_000).effects)).toEqual([{ kind: 'ci-red', runId: 9 }]);
  });

  it('a user-idle sleeper is woken by agent words, and the quote / notification is told', () => {
    expect(DEV_REACTIONS['mcp.say'].wakes).toBe(true);
    expect(DEV_REACTIONS['mcp.notify'].wakes).toBe(true);
    const sleeping = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_000).state;
    expect(sleeping.behavior.kind).toBe('sleep');
    const quoted = step(sleeping, say, 2_000);
    expect(notices(quoted.effects)).toEqual([{ kind: 'quote' }]);
    expect(quoted.state.behavior.kind).toBe('react');
    const notified = step(sleeping, notifyWarn, 2_000);
    expect(notices(notified.effects)).toEqual([{ kind: 'notify', level: 'warn' }]);
    expect(notified.state.behavior.kind).toBe('react');
  });

  it('hidden: no notice of any kind, and none once shown again', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_000).state;
    const run = drive(
      hidden,
      [
        [2_000, agent('helpers-start')],
        [2_100, ci('red', 3)],
        [2_200, say],
        [2_300, notifyWarn],
        [2_400, taken],
        [2_500, { type: 'visibility', shown: true }],
      ],
      20_000,
    );
    expect(run.log.flatMap((e) => notices(e.result.effects))).toEqual([]);
    expect(run.state.throttle.lastLineAt).toBeNull();
  });

  it.each(['lock', 'suspend'] as const)('away (%s): no notice', (power) => {
    const away = step(calm(), { type: 'power', state: power }, 1_000).state;
    for (const event of [agent('helpers-start'), ci('red', 3), say, notifyWarn, taken]) {
      expect(notices(step(away, event, 2_000).effects)).toEqual([]);
    }
  });
});

describe('mood (Q8, SPEC §4.5): DEV_MOOD deltas', () => {
  it('done and CI green raise, failed and CI red lower mood; affinity stays; PersistMood carries it', () => {
    const start = calm();
    const cases: readonly [CoreEvent, number][] = [
      [agent('done'), DEV_MOOD.done.mood],
      [agent('failed'), DEV_MOOD.failed.mood],
      [ci('red', 4), DEV_MOOD.red.mood],
    ];
    for (const [event, delta] of cases) {
      const result = step(start, event, 2_000);
      const want = moodAt(start.mood, 2_000) + delta;
      expect(result.state.mood).toEqual({ mood: want, affinity: start.mood.affinity, updatedAt: 2_000 });
      expect(effectsOf(result.effects, 'PersistMood')).toEqual([
        { type: 'PersistMood', id: start.character.id, mood: result.state.mood },
      ]);
    }
    // After the red's hold: an equal-priority green during it would queue, its mood moving when it plays.
    const red = step(start, ci('red', 4), 2_000);
    const greenAt = 2_000 + DEV_REACTIONS['ci.red'].holdMs + 1;
    const green = step(red.state, ci('green', 5), greenAt);
    expect(green.state.mood.mood).toBeCloseTo(moodAt(red.state.mood, greenAt) + DEV_MOOD.green.mood, 9);
  });

  it('other signals leave mood alone', () => {
    for (const event of [
      agent('session-start'),
      agent('needs-you'),
      agent('helpers-start'),
      ci('running'),
      taken,
      say,
      notifyWarn,
    ]) {
      const result = step(calm(), event, 2_000);
      expect(moodsOf(result)).toEqual([]);
      expect(result.state.mood).toEqual(calm().mood);
    }
  });

  it('CI per run: a red run counts once; a green counts (ciStep sends one only after a red)', () => {
    const once = step(calm(), ci('red', 4), 2_000);
    expect(moodsOf(step(once.state, ci('red', 4), 3_000))).toEqual([]);
    expect(moodsOf(step(calm(), ci('green', 4), 2_000))).toHaveLength(1);
  });

  it('agent facts count once per row cooldown per session; another session counts on its own after the floor', () => {
    const { cooldownMs, globalFloorMs } = DEV_REACTIONS['agent.failed'];
    const first = step(calm(), agent('failed', 'a'), 2_000);
    expect(moodsOf(step(first.state, agent('failed', 'a'), 2_000 + cooldownMs - 1))).toEqual([]);
    expect(moodsOf(step(first.state, agent('failed', 'b'), 2_000 + globalFloorMs - 1))).toEqual([]);
    expect(moodsOf(step(first.state, agent('failed', 'b'), 2_000 + globalFloorMs))).toHaveLength(1);
    expect(moodsOf(step(first.state, agent('failed', 'a'), 2_000 + cooldownMs))).toHaveLength(1);
  });

  it('with a chat open the delta still applies (the mark shows)', () => {
    const opened = step(calm(), { type: 'chat', op: 'open', side: 'left' }, 1_000).state;
    expect(moodsOf(step(opened, agent('done'), 2_000))).toHaveLength(1);
  });

  it('hidden or away: mood stays (the reaction is dropped)', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_000).state;
    const locked = step(calm(), { type: 'power', state: 'lock' }, 1_000).state;
    for (const state of [hidden, locked]) {
      for (const event of [agent('done'), agent('failed'), ci('red', 3)]) {
        const result = step(state, event, 2_000);
        expect(moodsOf(result)).toEqual([]);
        expect(result.state.mood).toEqual(state.mood);
      }
    }
  });

  it('queued behind a drag: two failures of one session move mood once, when the body plays', () => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 1_000);
    const run = driveFrom(
      at(dragged, 1_000),
      [
        [1_100, agent('failed', 'a')],
        [1_200, agent('failed', 'a')],
        [1_500, input({ kind: 'drag-end', x: 0, y: 0, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    expect(run.log.filter((e) => e.now <= 1_200).flatMap((e) => moodsOf(e.result))).toEqual([]);
    const persisted = run.log.flatMap((e) => moodsOf(e.result).map(() => e));
    expect(persisted).toHaveLength(1);
    const [played] = persisted;
    expect(played?.result.state.behavior).toMatchObject({ kind: 'react', reaction: 'agent.failed' });
    expect(shownAnims(played?.result.effects ?? [])).toEqual([DEV_REACTIONS['agent.failed'].anim]);
  });

  it('a queued body that plays later tells no second notice and moves mood once', () => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 1_000);
    const run = driveFrom(
      at(dragged, 1_000),
      [
        [1_100, ci('red', 8)],
        [1_500, input({ kind: 'drag-end', x: 0, y: 0, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    expect(run.log.flatMap((e) => notices(e.result.effects))).toEqual([{ kind: 'ci-red', runId: 8 }]);
    expect(noticesAt(run, 1_100)).toHaveLength(1);
    expect(run.log.flatMap((e) => moodsOf(e.result))).toHaveLength(1);
    expect(run.log.some((e) => e.result.state.behavior.kind === 'react' && e.now > 1_100)).toBe(true);
  });

  it('repeated failures cannot push mood below the range', () => {
    let state = calm();
    for (let i = 0; i < 100; i += 1)
      state = step(state, agent('failed', `s${String(i % 8)}`), 2_000 + i * 200_000).state;
    expect(state.mood.mood).toBeGreaterThanOrEqual(MOOD_RANGE.min);
  });

  it('repeated done and CI green across sessions cannot push mood above the range', () => {
    let state = calm();
    const persisted: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const t = 2_000 + i * 20_000;
      for (const [event, now] of [
        [agent('done', `s${String(i % 8)}`), t],
        [ci('red', i + 1), t + 5_000],
        [ci('green', i + 1), t + 10_000],
      ] as const) {
        const result = step(state, event, now);
        persisted.push(...moodsOf(result));
        state = result.state;
      }
    }
    expect(Math.max(...persisted)).toBe(MOOD_RANGE.max);
    expect(state.mood.mood).toBeLessThanOrEqual(MOOD_RANGE.max);
  });
});
