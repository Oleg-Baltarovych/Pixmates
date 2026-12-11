// Dev capture scenarios, pure part (plan M1-33): the switch argument, the fixed start state, the behaviour timeline,
// the switch half timings (D-29) and the behaviour checks a capture run records.
import { describe, expect, it } from 'vitest';
import { SWITCH_WALK_MAX_MS } from '../../../src/content/behavior.ts';
import { initialState } from '../../../src/core/state.ts';
import { AI_ACTIONS, CHAT_BODY } from '../../../src/content/ai-actions.ts';
import type { ChatPhase, CoreState, World } from '../../../src/core/types.ts';
import {
  CHAT_TURN,
  DEV_SCENARIO_REACTIONS,
  scenarioPhaseOf,
  scenarioArg,
  scenarioIndex,
  scenarioProblems,
  scenarioStart,
  switchHalves,
  type Phase,
} from '../../../src/main/dev/scenarios.ts';

const world: World = {
  workArea: { width: 1536, height: 824 },
  windows: [],
  scale: 4,
  scaleFactor: 1.25,
  layer: 'on-top',
  tzOffsetMin: 0,
};

function core(seed = 1): CoreState {
  const result = initialState({
    seed,
    character: { id: 'pixmates.maid', anims: ['idle_a', 'walk', 'turn', 'sit_edge', 'sleep'] },
    world,
    now: 1_000,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}

const phase = (kind: Phase['kind'], since: number, until: number | null, extra: Partial<Phase> = {}): Phase => ({
  kind,
  character: 'pixmates.maid',
  surface: 'floor',
  since,
  until,
  ...extra,
});

describe('scenarioArg', () => {
  it('names a known scenario, nothing when absent, an error otherwise', () => {
    expect(scenarioArg(undefined)).toEqual({ kind: 'none' });
    expect(scenarioArg('sit')).toEqual({ kind: 'scenario', scenario: 'sit' });
    expect(scenarioArg('chat')).toEqual({ kind: 'scenario', scenario: 'chat' });
    expect(scenarioArg('dance')).toMatchObject({ kind: 'error' });
    expect(scenarioArg('')).toMatchObject({ kind: 'error' });
  });
});

describe('scenarioStart', () => {
  it('stands the character idle at the spot from the fixed seed, nothing due, whatever it was doing', () => {
    const busy: CoreState = {
      ...core(99),
      behavior: { kind: 'sleep', since: 500, until: null },
      recent: [{ id: 'stroll', at: 900 }],
      hitThrough: false,
      wakeAt: 5_000,
    };
    const started = scenarioStart(busy, { surface: { kind: 'floor' }, x: 300, y: 824 }, 2_000);
    if (!started.ok) throw new Error(started.reason);
    const { state, effects } = started.step;
    expect(state.rng).toBe(core(33).rng);
    expect(state.character).toBe(busy.character);
    expect(state.pos).toEqual({ surface: { kind: 'floor' }, x: 300, y: 824 });
    expect(state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: 2_000, until: null });
    expect(state.recent).toEqual([]);
    expect(state.wakeAt).toBeNull();
    expect(state.hitThrough).toBe(true);
    expect(effects).toEqual(
      expect.arrayContaining([
        { type: 'Show', anim: 'idle_a', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: 300, y: 824 } },
        { type: 'SetHitThrough', ignore: true },
        { type: 'SetSensing', desktop: 'slow', idle: 'slow' },
      ]),
    );
  });

  it('a start the core refuses comes back with its reason (the run records it), not as a silent no-op', () => {
    const refused = scenarioStart(core(), { surface: { kind: 'floor' }, x: 300, y: 824 }, Number.NaN);
    expect(refused).toEqual({ ok: false, reason: 'the core refused the scenario start: non-finite' });
  });
});

describe('scenarioPhaseOf', () => {
  it('keeps the kind, times, character and surface, plus the switch mode and leg', () => {
    const state: CoreState = {
      ...core(),
      behavior: {
        kind: 'switch_out',
        mode: 'walk',
        leg: 'walk',
        dir: 'right',
        steps: 12,
        stepDip: 6.4,
        to: { character: core().character, mood: core().mood },
        since: 10,
        until: 1_210,
      },
    };
    expect(scenarioPhaseOf(state)).toEqual({
      kind: 'switch_out',
      character: 'pixmates.maid',
      surface: 'floor',
      since: 10,
      until: 1_210,
      mode: 'walk',
      leg: 'walk',
    });
  });
});

describe('scenarioPhaseOf (chat)', () => {
  it('keeps the chat phase and the anim shown, so the emotion beat and the talk body read apart', () => {
    const state: CoreState = {
      ...core(),
      behavior: { kind: 'chat', phase: 'talking', anim: 'happy', facing: 'right', since: 10, until: 1_210 },
    };
    expect(scenarioPhaseOf(state)).toEqual({
      kind: 'chat',
      character: 'pixmates.maid',
      surface: 'floor',
      since: 10,
      until: 1_210,
      chat: 'talking',
      anim: 'happy',
    });
  });
});

describe('switchHalves', () => {
  it('times each half of each switch; only the walk leg counts toward SWITCH_WALK_MAX_MS (D-29)', () => {
    const timeline = [
      phase('idle', 0, null),
      phase('switch_out', 100, 300, { mode: 'walk', leg: 'turn' }),
      phase('switch_out', 300, 2_700, { mode: 'walk', leg: 'walk' }),
      phase('switch_in', 2_700, 5_100, { mode: 'walk', character: 'pixmates.goth' }),
      phase('turn', 5_100, 5_300, { character: 'pixmates.goth' }),
      phase('idle', 5_300, null, { character: 'pixmates.goth' }),
      phase('switch_out', 9_000, 9_400, { mode: 'poof', character: 'pixmates.goth' }),
      phase('switch_in', 9_400, 9_800, { mode: 'poof' }),
      phase('idle', 9_800, null),
    ];
    expect(switchHalves(timeline)).toEqual([
      {
        from: 'pixmates.maid',
        to: 'pixmates.goth',
        out: { mode: 'walk', ms: 2_600, walkMs: 2_400 },
        in: { mode: 'walk', ms: 2_400, walkMs: 2_400 },
        withinWalkMax: true,
      },
      {
        from: 'pixmates.goth',
        to: 'pixmates.maid',
        out: { mode: 'poof', ms: 400, walkMs: 0 },
        in: { mode: 'poof', ms: 400, walkMs: 0 },
        withinWalkMax: true,
      },
    ]);
  });

  it('flags a walk half over the limit', () => {
    const over = SWITCH_WALK_MAX_MS + 100;
    const [half] = switchHalves([
      phase('switch_out', 0, over, { mode: 'walk', leg: 'walk' }),
      phase('switch_in', over, over + 400, { mode: 'poof', character: 'pixmates.goth' }),
    ]);
    expect(half?.withinWalkMax).toBe(false);
  });
});

describe('scenarioProblems', () => {
  it('passes a walk that turned, walked and turned back', () => {
    const ok = [phase('idle', 0, null), phase('turn', 0, 200), phase('walk', 200, 3_000), phase('turn', 3_000, 3_200)];
    expect(scenarioProblems('walk', ok)).toEqual([]);
    expect(scenarioProblems('walk', ok.slice(0, 2))).toEqual(['expected walk → turn after turn']);
  });

  it('wants the sit on a window top', () => {
    expect(scenarioProblems('sit', [phase('sit_edge', 0, 9_000, { surface: 'window_top' })])).toEqual([]);
    expect(scenarioProblems('sit', [phase('sit_edge', 0, 9_000)])).toEqual(['sit_edge not on a window top']);
  });

  it('wants drag → fall → land for a fling and sleep → react for a sleep with a wake', () => {
    expect(scenarioProblems('fling', [phase('drag', 0, null), phase('fall', 1, 2), phase('land', 2, 3)])).toEqual([]);
    expect(scenarioProblems('sleep', [phase('sleep', 0, null), phase('react', 5, 6)])).toEqual([]);
    expect(scenarioProblems('sleep', [phase('idle', 0, null)])).toEqual(['expected sleep → react']);
  });

  it('wants one walk-off and one poof for a switch', () => {
    const walk = [
      phase('switch_out', 0, 2_000, { mode: 'walk', leg: 'walk' }),
      phase('switch_in', 2_000, 4_000, { mode: 'walk', character: 'pixmates.goth' }),
    ];
    const poof = [
      phase('switch_out', 5_000, 5_400, { mode: 'poof' }),
      phase('switch_in', 5_400, 5_800, { mode: 'poof', character: 'pixmates.goth' }),
    ];
    expect(scenarioProblems('switch', [...walk, ...poof])).toEqual([]);
    expect(scenarioProblems('switch', [...poof, ...poof])).toEqual(['expected a switch that leaves by walk']);
    expect(scenarioProblems('switch', walk)).toEqual(['expected a switch that leaves by poof']);
  });
});

describe('scenarioProblems (chat)', () => {
  const chat = (at: number, phase: ChatPhase, anim: string): Phase => ({
    ...phaseOf('chat', at),
    chat: phase,
    anim,
  });
  const phaseOf = (kind: Phase['kind'], at: number): Phase => phase(kind, at, null);
  const turn = [
    phaseOf('idle', 0),
    chat(100, 'listening', CHAT_BODY.attending),
    chat(200, 'thinking', CHAT_BODY.thinking),
    chat(300, 'talking', CHAT_TURN.emotion),
    chat(400, 'talking', CHAT_BODY.talking),
    chat(500, 'acting', AI_ACTIONS[CHAT_TURN.action].anim),
    chat(600, 'listening', CHAT_BODY.attending),
    phaseOf('idle', 700),
  ];

  it('passes one turn: think, the emotion beat, talk, the action, attending again', () => {
    expect(scenarioProblems('chat', turn)).toEqual([]);
  });

  it('names the beat that never showed', () => {
    expect(
      scenarioProblems(
        'chat',
        turn.filter((p) => p.anim !== CHAT_TURN.emotion),
      ),
    ).toEqual([
      `expected talking ${CHAT_TURN.emotion} → talking ${CHAT_BODY.talking} → acting ${AI_ACTIONS[CHAT_TURN.action].anim} → listening ${CHAT_BODY.attending} after listening ${CHAT_BODY.attending} → thinking ${CHAT_BODY.thinking}`,
    ]);
    expect(scenarioProblems('chat', [phaseOf('idle', 0)])).toEqual([expect.stringMatching(/^expected listening /)]);
  });
});

describe('scenarioPhaseOf (react)', () => {
  it('keeps the reaction row and the anim, so each dev reaction reads apart (M4-22)', () => {
    const state: CoreState = {
      ...core(),
      behavior: {
        kind: 'react',
        reaction: 'agent.needs-you',
        anim: 'worried',
        resume: { kind: 'idle', anim: 'idle_a' },
        restUntil: null,
        since: 10,
        until: 3_010,
      },
    };
    expect(scenarioPhaseOf(state)).toMatchObject({ kind: 'react', reaction: 'agent.needs-you', anim: 'worried' });
  });
});

describe('scenarioProblems (dev)', () => {
  const react = (at: number, reaction: string): Phase => phase('react', at, at + 2_000, { reaction });

  it('passes each hook and CI reaction in order, other phases between them', () => {
    const timeline = DEV_SCENARIO_REACTIONS.flatMap((key, i) => [
      react(i * 3_000, key),
      phase('idle', i * 3_000 + 2_000, null),
    ]);
    expect(scenarioArg('dev')).toEqual({ kind: 'scenario', scenario: 'dev' });
    expect(scenarioProblems('dev', timeline)).toEqual([]);
  });

  it('names the reaction the core never showed', () => {
    const timeline = DEV_SCENARIO_REACTIONS.filter((key) => key !== 'ci.red').map((key, i) => react(i * 3_000, key));
    expect(scenarioProblems('dev', timeline)).toEqual([expect.stringMatching(/^expected react ci\.red after /)]);
  });
});

describe('scenarioIndex', () => {
  it('lists every character with its shots (light and dark) and problems', () => {
    const md = scenarioIndex('walk', [
      { id: 'pixmates.maid', shots: ['01-turn', '02-walk'], problems: [] },
      { id: 'pixmates.goth', shots: [], problems: ['expected turn → walk → turn'] },
    ]);
    expect(md).toContain('# M1-33 capture: walk');
    expect(md).toContain('![maid 01-turn light](maid/01-turn-light.png)');
    expect(md).toContain('![maid 02-walk dark](maid/02-walk-dark.png)');
    expect(md).toContain('expected turn → walk → turn');
  });
});
