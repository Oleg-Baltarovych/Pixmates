// The `chat` behaviour (plan M2 Design → Core → Engine, M2-07): `chat` / `turn` events drive the body while the chat
// bubble is open — attending, thinking, the reply's emotion then talking, the reply's action once at the end — with
// `Show` effects facing the bubble's side; drag preempts it and the chat resumes after the landing; hidden and a switch
// end it (`EndChat`); cursor reactions, the menu, activities and sleep wait until it closes. Replayed with explicit
// seeds and `now`.
import { describe, expect, it } from 'vitest';
import { AI_ACTIONS, CHAT_BODY, CHAT_EMOTION_HOLD_MS } from '../../../src/content/ai-actions.ts';
import { PRIORITY, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { arbitrate, rowOf } from '../../../src/core/behavior/priorities.ts';
import type { Behavior, CoreEvent, CoreState, Effect, MoodState } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWindow, makeWorld } from '../../fixtures/core-state.ts';
import { drive, driveFrom, effectsOf, input, shows, type Run, type Script } from '../../fixtures/engine.ts';

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk', 'sad'] as const;
const MOOD: MoodState = { mood: 50, affinity: 0, updatedAt: 0 };

/** A rested state (nothing due) of a character with the chat body anims. */
const calm = (overrides: Partial<CoreState> = {}, seed = 7): CoreState =>
  makeCoreState({ wakeAt: null, ...overrides }, { seed, character: makeCharacter(ANIMS) });

const open = (side: 'left' | 'right' = 'left'): CoreEvent => ({ type: 'chat', op: 'open', side });
const close: CoreEvent = { type: 'chat', op: 'close' };
const thinking: CoreEvent = { type: 'turn', phase: 'thinking' };
const talking = (emotion: string | null = null): CoreEvent => ({ type: 'turn', phase: 'talking', emotion });
const done = (action: 'wave' | 'jump' | 'point_at_chat' | null = null): CoreEvent => ({
  type: 'turn',
  phase: 'done',
  action,
});

type Show = Extract<Effect, { type: 'Show' }>;
const pose = ({ anim, facing }: Show): string => `${anim}/${facing}`;
const poses = (effects: readonly Effect[]): string[] => shows(effects).map(pose);
const chatOf = (behavior: Behavior): Extract<Behavior, { kind: 'chat' }> => {
  if (behavior.kind !== 'chat') throw new Error(`not chatting: ${behavior.kind}`);
  return behavior;
};

describe('chat phases → Show', () => {
  it('open: attending toward the bubble where it stands, nothing due; the menu-free body is CHAT_BODY', () => {
    const start = calm();
    const result = step(start, open('left'), 2_000);
    expect(chatOf(result.state.behavior).phase).toBe('listening');
    expect(result.state.chat).toEqual({ side: 'left', phase: 'listening' });
    expect(shows(result.effects)).toEqual([
      {
        type: 'Show',
        anim: CHAT_BODY.attending,
        facing: 'left',
        playback: 'fwd',
        motion: { kind: 'still', x: start.pos.x, y: start.pos.y },
      },
    ]);
    expect(result.wakeAt).toBeNull();
  });

  it('a whole turn: think → emotion → talk after the emotion beat → action → attending after its hold', () => {
    const run = drive(
      calm(),
      [
        [1_000, open('right')],
        [2_000, thinking],
        [5_000, talking('happy')],
        [9_000, done('wave')],
      ],
      30_000,
    );
    expect(poses(run.effects)).toEqual([
      `${CHAT_BODY.attending}/right`,
      `${CHAT_BODY.thinking}/right`,
      'happy/right',
      `${CHAT_BODY.talking}/right`,
      `${AI_ACTIONS.wave.anim}/front`,
      `${CHAT_BODY.attending}/right`,
    ]);
    const times = run.log.filter((entry) => shows(entry.result.effects).length > 0).map((entry) => entry.now);
    expect(times).toEqual([1_000, 2_000, 5_000, 5_000 + CHAT_EMOTION_HOLD_MS, 9_000, 9_000 + AI_ACTIONS.wave.holdMs]);
    expect(chatOf(run.state.behavior).phase).toBe('listening');
    expect(run.wakeAt).toBeNull();
  });

  it('talking without an emotion, with `neutral`, one the pack lacks or a pack pose that is no chat emotion goes straight to talk', () => {
    // `walk`, `turn`, `drag`, `wave`, `sad` are anims of this pack but not in CHAT_EMOTIONS: never a chat beat.
    for (const emotion of [null, 'neutral', 'cry', 'walk', 'turn', 'drag', 'wave', 'sad']) {
      const run = drive(calm(), [
        [1_000, open()],
        [2_000, talking(emotion)],
      ]);
      expect(poses(run.log.at(-1)?.result.effects ?? [])).toEqual([`${CHAT_BODY.talking}/left`]);
      expect(run.wakeAt).toBeNull();
    }
  });

  it('done without an action settles back to attending at once', () => {
    const run = drive(calm(), [
      [1_000, open()],
      [2_000, talking()],
      [3_000, done()],
    ]);
    expect(poses(run.log.at(-1)?.result.effects ?? [])).toEqual([`${CHAT_BODY.attending}/left`]);
    expect(run.state.chat).toEqual({ side: 'left', phase: 'listening' });
  });

  it('point_at_chat faces the bubble; when its anim is the one already shown it falls back to wave (M2-17)', () => {
    // Attending → point_at_chat (talk toward the bubble) is visible.
    const fromListening = drive(calm(), [
      [1_000, open('right')],
      [2_000, done('point_at_chat')],
    ]);
    expect(poses(fromListening.log.at(-1)?.result.effects ?? [])).toEqual([`${AI_ACTIONS.point_at_chat.anim}/right`]);
    // While talking toward the bubble the same pose would be invisible → wave.
    const fromTalking = drive(calm(), [
      [1_000, open('right')],
      [2_000, talking()],
      [3_000, done('point_at_chat')],
    ]);
    expect(poses(fromTalking.log.at(-1)?.result.effects ?? [])).toEqual([`${AI_ACTIONS.wave.anim}/front`]);
    expect(fromTalking.wakeAt).toBe(3_000 + AI_ACTIONS.wave.holdMs);
  });

  it('jump plays happy, or wave while the happy emotion beat is still shown', () => {
    const afterTalk = drive(calm(), [
      [1_000, open()],
      [2_000, talking('happy')],
      [2_000 + CHAT_EMOTION_HOLD_MS + 500, done('jump')],
    ]);
    expect(poses(afterTalk.log.at(-1)?.result.effects ?? [])).toEqual([`${AI_ACTIONS.jump.anim}/front`]);
    const duringBeat = drive(calm(), [
      [1_000, open()],
      [2_000, talking('happy')],
      [2_100, done('jump')],
    ]);
    expect(poses(duringBeat.log.at(-1)?.result.effects ?? [])).toEqual([`${AI_ACTIONS.wave.anim}/front`]);
  });

  it('a pack without the chat anims shows its base idle; without the action anim (and no wave) the action is skipped', () => {
    const bare = makeCoreState({ wakeAt: null }, { character: makeCharacter(['idle', 'walk', 'turn']) });
    const run = drive(bare, [
      [1_000, open()],
      [2_000, thinking],
      [3_000, talking('happy')],
      [4_000, done('jump')],
    ]);
    // One Show: a phase whose pose is the one already shown does not restart the loop.
    expect(poses(run.effects)).toEqual(['idle/left']);
    expect(chatOf(run.state.behavior).phase).toBe('listening');
  });

  it('opening again on the other side re-faces; a second open on the same side changes nothing', () => {
    const opened = step(calm(), open('left'), 1_000).state;
    expect(step(opened, open('left'), 1_500)).toEqual({ state: opened, effects: [], wakeAt: null });
    const moved = step(opened, open('right'), 2_000);
    expect(poses(moved.effects)).toEqual([`${CHAT_BODY.attending}/right`]);
    expect(moved.state.chat?.side).toBe('right');
  });

  it('turn events without an open chat change nothing', () => {
    const start = calm();
    for (const event of [thinking, talking('happy'), done('wave'), close]) {
      expect(step(start, event, 2_000)).toEqual({ state: start, effects: [], wakeAt: null });
    }
  });
});

describe('chat deadlines', () => {
  it('the clock stepping back during the emotion beat ends the beat at once (talk shown)', () => {
    const beat = drive(calm(), [
      [10_000, open()],
      [11_000, talking('happy')],
    ]);
    const back = step(beat.state, { type: 'tick' }, 5_000);
    expect(poses(back.effects)).toEqual([`${CHAT_BODY.talking}/left`]);
    expect(back.wakeAt).toBeNull();
  });

  it('a stale deadline on an open chat is dropped, never acted on', () => {
    const opened = step(calm(), open(), 1_000).state;
    const stale = step({ ...opened, wakeAt: 1_500 }, { type: 'tick' }, 2_000);
    expect(stale.effects).toEqual([]);
    expect(stale.state.wakeAt).toBeNull();
    expect(stale.state.behavior).toEqual(opened.behavior);
  });
});

describe('chat and normal life', () => {
  it('no activities, walks or idle picks while open, however long; close → back to normal life', () => {
    const run = drive(calm(), [[1_000, open()]], 3_600_000);
    expect(run.log).toHaveLength(1);
    const closed = driveFrom(run, [[3_600_000, close]], 3_900_000);
    const after = closed.log[0]?.result;
    expect(after?.state.chat).toBeNull();
    expect(after?.state.behavior.kind).not.toBe('chat');
    expect(shows(after?.effects ?? [])).toHaveLength(1);
    // Life goes on: more picks follow.
    expect(shows(closed.effects).length).toBeGreaterThan(1);
  });

  it('closing in the middle of an action or the emotion beat ends it too', () => {
    const run = drive(calm(), [
      [1_000, open()],
      [2_000, talking('happy')],
      [2_100, close],
    ]);
    expect(run.state.chat).toBeNull();
    expect(run.state.behavior.kind).not.toBe('chat');
  });

  it('an open chat interrupts a walk where the walker stands now', () => {
    const run = drive(makeCoreState({}, { seed: 7, character: makeCharacter(ANIMS) }), [], 120_000);
    const walking = run.log.find((entry) => entry.result.state.behavior.kind === 'walk');
    if (walking === undefined) throw new Error('no walk');
    const { behavior } = walking.result.state;
    if (behavior.kind !== 'walk') throw new Error('unreachable');
    const mid = (behavior.since + behavior.until) / 2;
    const result = step(walking.result.state, open(), mid);
    expect(result.state.behavior.kind).toBe('chat');
    const [shown] = shows(result.effects);
    expect(shown?.motion).toEqual({ kind: 'still', x: result.state.pos.x, y: result.state.pos.y });
    expect(result.state.pos.x).not.toBe(behavior.x0);
  });

  it('cursor reactions and the radial menu wait while it is open (chat 62 > menu 60 > cursor 55)', () => {
    const opened = step(calm(), open(), 1_000).state;
    const poked = step(opened, input({ kind: 'click' }), 1_200);
    expect(poked.state.behavior.kind).toBe('chat');
    expect(shows(poked.effects)).toEqual([]);
    const menu = step(opened, input({ kind: 'context-menu', x: 10, y: 10 }), 1_200);
    expect(menu.state.behavior.kind).toBe('chat');
    expect(effectsOf(menu.effects, 'OpenMenu')).toEqual([]);
  });

  it('an idle report does not put it to sleep while open (typing in the bubble is not seen as input); it does once the chat closes', () => {
    const opened = step(calm(), open(), 1_000).state;
    const idle = step(opened, { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS + 1 }, 2_000);
    expect(idle.state.behavior.kind).toBe('chat');
    expect(effectsOf(idle.effects, 'EndChat')).toEqual([]);
    expect(step(idle.state, close, 4_000).state.behavior.kind).toBe('sleep');
  });

  it.each(['lock', 'suspend'] as const)('%s ends the chat: EndChat{away}, then it sleeps where it stands', (power) => {
    const run = drive(calm(), [
      [1_000, open()],
      [2_000, thinking],
      [3_000, { type: 'power', state: power }],
    ]);
    const away = run.log.at(-1)?.result;
    expect(effectsOf(away?.effects ?? [], 'EndChat')).toEqual([{ type: 'EndChat', reason: 'away' }]);
    expect(away?.state.chat).toBeNull();
    expect(away?.state.behavior.kind).toBe('sleep');
    expect(shows(away?.effects ?? [])).toHaveLength(1);
    // A turn still arriving after the end changes nothing.
    const late = step(run.state, talking('happy'), 3_500);
    expect(late.state).toEqual(run.state);
    expect(late.effects).toEqual([]);
  });

  it('a lock during a drag ends the chat at once; it sleeps after the landing', () => {
    const run = drive(
      calm(),
      [
        [1_000, open()],
        [2_000, input({ kind: 'drag-start' })],
        [2_500, { type: 'power', state: 'lock' }],
        [3_000, input({ kind: 'drag-end', x: 600, y: 300, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    const locked = run.log.find((entry) => entry.event.type === 'power')?.result;
    expect(locked?.state.behavior.kind).toBe('drag');
    expect(effectsOf(locked?.effects ?? [], 'EndChat')).toEqual([{ type: 'EndChat', reason: 'away' }]);
    expect(effectsOf(run.effects, 'EndChat')).toHaveLength(1);
    expect(run.state.chat).toBeNull();
    expect(run.state.behavior.kind).toBe('sleep');
  });

  it('opening the chat wakes a sleeper (the hotkey is input: the user is present)', () => {
    const asleep = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS + 1 }, 1_000).state;
    expect(asleep.behavior.kind).toBe('sleep');
    const woken = step(asleep, open(), 2_000);
    expect(woken.state.behavior.kind).toBe('chat');
    expect(woken.state.presence.idleMs).toBe(0);
    expect(effectsOf(woken.effects, 'SetSensing')).toHaveLength(1);
    expect(step(woken.state, close, 3_000).state.behavior.kind).not.toBe('sleep');
  });
});

describe('preemption', () => {
  it('the priority table: chat sits at 62; drag, hidden and switch preempt it, cursor / menu / sleep wait', () => {
    const chat = chatOf(step(calm(), open(), 1_000).state.behavior);
    expect(rowOf(chat)).toBe('chat');
    expect(PRIORITY.chat).toBeGreaterThan(PRIORITY.menu);
    expect(PRIORITY.chat).toBeLessThan(PRIORITY.switch);
    expect(arbitrate(chat, 'drag')).toBe('preempt');
    expect(arbitrate(chat, 'hidden')).toBe('preempt');
    expect(arbitrate(chat, 'switch')).toBe('preempt');
    expect(arbitrate(chat, 'menu')).toBe('defer');
    expect(arbitrate(chat, 'cursor')).toBe('defer');
    expect(arbitrate(chat, 'sleep')).toBe('defer');
    expect(arbitrate(chat, 'activity')).toBe('defer');
    expect(arbitrate({ kind: 'idle', anim: 'idle_a', since: 0, until: null }, 'chat')).toBe('preempt');
    expect(arbitrate({ kind: 'menu', since: 0, until: null }, 'chat')).toBe('preempt');
  });

  it('drag keeps the chat: turns during the drag and flight are remembered, the chat resumes after the landing', () => {
    const run = drive(
      calm(),
      [
        [1_000, open('right')],
        [2_000, thinking],
        [3_000, input({ kind: 'drag-start' })],
        [3_500, talking('happy')],
        [4_000, input({ kind: 'drag-end', x: 600, y: 300, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    expect(effectsOf(run.effects, 'EndChat')).toEqual([]);
    expect(run.state.chat).toEqual({ side: 'right', phase: 'talking' });
    // After the landing: straight to the talk body (no stale emotion beat), facing the bubble.
    expect(poses(run.effects).slice(-1)).toEqual([`${CHAT_BODY.talking}/right`]);
    expect(run.state.behavior.kind).toBe('chat');
    expect(run.wakeAt).toBeNull();
  });

  it('an action that came during the drag is not replayed; attending resumes', () => {
    const run = drive(
      calm(),
      [
        [1_000, open()],
        [2_000, input({ kind: 'drag-start' })],
        [2_500, done('wave')],
        [3_000, input({ kind: 'drag-end', x: 600, y: 300, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    expect(poses(run.effects)).not.toContain(`${AI_ACTIONS.wave.anim}/front`);
    expect(chatOf(run.state.behavior).phase).toBe('listening');
  });

  it('closing during a drag: after the landing normal life goes on', () => {
    const run = drive(
      calm(),
      [
        [1_000, open()],
        [2_000, input({ kind: 'drag-start' })],
        [2_500, close],
        [3_000, input({ kind: 'drag-end', x: 600, y: 300, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    expect(run.state.chat).toBeNull();
    expect(run.state.behavior.kind).not.toBe('chat');
  });

  it('opening during a flight waits for the landing', () => {
    const run = drive(calm(), [
      [1_000, input({ kind: 'drag-start' })],
      [1_500, input({ kind: 'drag-end', x: 600, y: 200, vx: 0, vy: 0 })],
      [1_600, open('right')],
    ]);
    expect(run.state.behavior.kind).toBe('fall');
    expect(run.state.chat).toEqual({ side: 'right', phase: 'listening' });
    const landed = driveFrom(run, [], 20_000);
    expect(landed.state.behavior.kind).toBe('chat');
  });

  it('the window under it closes: it falls, lands and goes on chatting', () => {
    const world = makeWorld({ windows: [makeWindow('w1', 1_000, 500, 900, 400)] });
    const onWindow = calm({
      world,
      pos: { surface: { kind: 'window_top', id: 'w1', left: 1_000, right: 1_900, y: 500 }, x: 1_500, y: 500 },
    });
    const run = drive(
      onWindow,
      [
        [1_000, open()],
        [2_000, { type: 'world', world: makeWorld() }],
      ],
      20_000,
    );
    expect(run.log[1]?.result.state.behavior.kind).toBe('fall');
    expect(chatOf(run.state.behavior).phase).toBe('listening');
    expect(run.state.pos.surface.kind).toBe('floor');
  });

  it('hidden (fullscreen, tray hide) ends the chat: EndChat{hidden}; the turn is dropped; shown again → normal life', () => {
    const run = drive(
      calm(),
      [
        [1_000, open()],
        [2_000, thinking],
        [3_000, { type: 'visibility', shown: false }],
        [3_500, talking('happy')],
        [4_000, { type: 'visibility', shown: true }],
      ],
      60_000,
    );
    const hid = run.log.find((entry) => entry.event.type === 'visibility');
    expect(hid?.result.state.behavior.kind).toBe('hidden');
    expect(effectsOf(hid?.result.effects ?? [], 'EndChat')).toEqual([{ type: 'EndChat', reason: 'hidden' }]);
    expect(run.state.chat).toBeNull();
    expect(run.log.some((entry) => entry.result.state.behavior.kind === 'chat' && entry.now > 3_000)).toBe(false);
  });

  it('hidden during a drag waits for the landing (drag 100 > hidden 95): the chat stays open until then', () => {
    const run = drive(
      calm(),
      [
        [1_000, open()],
        [2_000, input({ kind: 'drag-start' })],
        [2_500, { type: 'visibility', shown: false }],
        [3_000, input({ kind: 'drag-end', x: 600, y: 200, vx: 0, vy: 0 })],
      ],
      20_000,
    );
    const hid = run.log.find((entry) => entry.event.type === 'visibility')?.result;
    expect(hid?.state.behavior.kind).toBe('drag');
    expect(hid?.state.chat).not.toBeNull();
    expect(effectsOf(hid?.effects ?? [], 'EndChat')).toEqual([]);
    const ended = run.log.find((entry) => effectsOf(entry.result.effects, 'EndChat').length > 0);
    expect(ended?.now).toBeGreaterThan(3_000);
    expect(ended?.result.state.behavior.kind).toBe('hidden');
    expect(effectsOf(ended?.result.effects ?? [], 'EndChat')).toEqual([{ type: 'EndChat', reason: 'hidden' }]);
    expect(run.state.chat).toBeNull();
  });

  it('open while hidden is refused at once with EndChat{hidden}', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_000).state;
    const result = step(hidden, open(), 2_000);
    expect(result.effects).toEqual([{ type: 'EndChat', reason: 'hidden' }]);
    expect(result.state).toEqual(hidden);
  });

  it('a switch ends the chat when the old character starts to leave: EndChat{switch}', () => {
    const run = drive(calm(), [
      [1_000, open()],
      [2_000, thinking],
      [3_000, { type: 'switch', to: 'pixmates.goth', mood: MOOD }],
      [3_200, { type: 'character-loaded', id: 'pixmates.goth', ok: true, anims: ['idle_a', 'walk', 'turn'] }],
    ]);
    const leaving = run.log.at(-1)?.result;
    expect(leaving?.state.behavior.kind).toBe('switch_out');
    expect(effectsOf(leaving?.effects ?? [], 'EndChat')).toEqual([{ type: 'EndChat', reason: 'switch' }]);
    expect(leaving?.state.chat).toBeNull();
    // The loading request alone changes nothing on stage.
    expect(run.log[2]?.result.state.behavior.kind).toBe('chat');
  });

  it('open during a switch on stage is refused with EndChat{switch}', () => {
    const leaving = drive(calm(), [
      [1_000, { type: 'switch', to: 'pixmates.goth', mood: MOOD }],
      [1_200, { type: 'character-loaded', id: 'pixmates.goth', ok: true, anims: ['idle_a', 'walk', 'turn'] }],
    ]).state;
    expect(leaving.behavior.kind).toBe('switch_out');
    const result = step(leaving, open(), 1_300);
    expect(effectsOf(result.effects, 'EndChat')).toEqual([{ type: 'EndChat', reason: 'switch' }]);
    expect(result.state.chat).toBeNull();
  });
});

describe('input checks', () => {
  it.each<[string, CoreEvent]>([
    ['an unknown side', { type: 'chat', op: 'open', side: 'up' as 'left' }],
    ['an unknown action', { type: 'turn', phase: 'done', action: 'dance' as 'wave' }],
    ['an empty emotion', { type: 'turn', phase: 'talking', emotion: '' }],
    ['an oversize emotion', { type: 'turn', phase: 'talking', emotion: 'x'.repeat(200) }],
  ])('%s is rejected, state unchanged', (_, event) => {
    const opened = step(calm(), open(), 1_000).state;
    const result = step(opened, event, 2_000);
    expect(result.state).toBe(opened);
    expect(result.effects).toEqual([{ type: 'Rejected', event: event.type, reason: 'out-of-range' }]);
  });
});

describe('replay determinism', () => {
  const SCRIPT: Script = [
    [5_000, open('right')],
    [6_000, thinking],
    [7_500, input({ kind: 'click' })],
    [9_000, talking('happy')],
    [12_000, done('point_at_chat')],
    [20_000, input({ kind: 'drag-start' })],
    [20_400, input({ kind: 'drag-end', x: 300, y: 400, vx: 300, vy: -500 })],
    [30_000, thinking],
    [33_000, talking('sad')],
    [36_000, done('jump')],
    [50_000, close],
    [60_000, open('left')],
    [61_000, { type: 'visibility', shown: false }],
    [70_000, { type: 'visibility', shown: true }],
  ];

  const run = (seed: number): Run => drive(calm({ wakeAt: 1_000 }, seed), SCRIPT, 600_000);

  it('the same seed and chat script give a byte-identical log', () => {
    const a = run(7);
    expect(effectsOf(a.effects, 'EndChat')).toHaveLength(1);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(run(7).log));
  });

  // Stopped while talking after the drag (no beat), inside the `happy` emotion beat, inside the action's hold.
  it.each([
    [34_000, 'talking', null],
    [9_500, 'talking', 9_000 + CHAT_EMOTION_HOLD_MS],
    [12_500, 'acting', 12_000 + AI_ACTIONS.wave.holdMs],
  ] as const)(
    'a run stopped mid-chat at %i (%s), JSON round-tripped and carried on matches the whole run',
    (cut, phase, until) => {
      const whole = run(3);
      const first = drive(
        calm({ wakeAt: 1_000 }, 3),
        SCRIPT.filter(([t]) => t <= cut),
        cut,
      );
      const cutAt = chatOf(first.state.behavior);
      expect([cutAt.phase, cutAt.until]).toEqual([phase, until]);
      const copy = JSON.parse(JSON.stringify(first.state)) as CoreState;
      const rest = driveFrom(
        { ...first, state: copy },
        SCRIPT.filter(([t]) => t > cut),
        600_000,
      );
      expect(JSON.stringify([...first.log, ...rest.log])).toBe(JSON.stringify(whole.log));
    },
  );
});
