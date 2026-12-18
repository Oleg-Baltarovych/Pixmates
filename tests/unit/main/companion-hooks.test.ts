// Hooks → slots → stage (plan M4-10, criterion 1): the hook event → agent signal table, the session → slot map (same
// session same slot, LRU at `DEV_SLOTS_MAX`, TTL, `__proto__`, the shared bare slot), a real loopback hook POST that
// reaches the core through `StageController.devEvent`, the rotating-session cap (mint rate + the core's per-row
// global floor), and a log capture over a full hook session: no session id,
// cwd, tool name or payload text in any log line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEV_REACTIONS,
  DEV_SLOT_MINT_RATE,
  DEV_SLOT_TTL_MS,
  DEV_SLOTS_MAX,
  HOOK_BODY_MAX,
  LOCAL_SERVER,
} from '../../../src/content/dev.ts';
import type { AgentKind, DevSignal } from '../../../src/core/dev/signals.ts';
import type { CoreEvent } from '../../../src/core/types.ts';
import {
  agentKindOf,
  BARE_SLOT,
  createHookSink,
  createSessionSlots,
  NEEDS_YOU_NOTIFICATIONS,
} from '../../../src/main/companion/hook-signals.ts';
import { createHookRoutes } from '../../../src/main/companion/hooks-route.ts';
import { type LocalServer, startLocalServer } from '../../../src/main/companion/server.ts';
import type { StageController } from '../../../src/main/stage/controller.ts';
import type { TokenVia } from '../../../src/shared/claude-code.ts';
import {
  bareHook,
  HOOK_EVENT_NAMES,
  HOOK_EVENTS,
  type HookEvent,
  type HookFields,
  NOTIFICATION_TYPES,
  parseHook,
} from '../../../src/shared/hooks.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive } from '../../fixtures/engine.ts';
import { ALL_ANIMS, rig, stubPack } from '../../fixtures/stage-controller.ts';
import { goodHeaders, raw } from './companion-client.ts';

const fields = (event: HookEvent, extra: Record<string, unknown> = {}): HookFields => {
  const parsed = parseHook(event, { hook_event_name: HOOK_EVENT_NAMES[event], session_id: 'x', ...extra });
  if (parsed === null) throw new Error(`test payload refused: ${event}`);
  // `HookFieldsOf<E>` is a member of the union by construction; TS cannot narrow the generic (as `hooks-route.ts`).
  return parsed as HookFields;
};

describe('agentKindOf: hook event → agent signal kind', () => {
  it.each<[HookEvent, Record<string, unknown>, AgentKind | null]>([
    ['session-start', {}, 'session-start'],
    ['permission-request', { tool_name: 'Bash' }, 'needs-you'],
    ['notification', { notification_type: 'permission_prompt' }, 'needs-you'],
    ['notification', { notification_type: 'idle_prompt' }, 'needs-you'],
    ['notification', { notification_type: 'auth_success' }, null],
    ['notification', { notification_type: 'something_new' }, null],
    ['stop', {}, 'done'],
    ['stop-failure', { error: 'rate_limit' }, 'failed'],
    ['post-tool-use-failure', { tool_name: 'Bash', is_interrupt: false }, 'failed'],
    ['post-tool-use-failure', { tool_name: 'Bash' }, 'failed'],
    ['post-tool-use-failure', { tool_name: 'Bash', is_interrupt: true }, null],
    ['subagent-start', { agent_type: 'Explore' }, 'helpers-start'],
    ['subagent-stop', { agent_type: 'Explore' }, 'helpers-stop'],
    ['session-end', {}, 'session-end'],
  ])('%s %j → %s', (event, extra, kind) => {
    expect(agentKindOf(fields(event, extra))).toBe(kind);
  });

  it('notification types: exactly the ones where Claude Code waits on the user mean needs-you', () => {
    const needsYou = NOTIFICATION_TYPES.filter((type) =>
      agentKindOf(fields('notification', { notification_type: type })),
    );
    expect(needsYou).toEqual([
      'permission_prompt',
      'idle_prompt',
      'elicitation_dialog',
      'elicitation_url_dialog',
      'agent_needs_input',
    ]);
    expect([...NEEDS_YOU_NOTIFICATIONS].sort()).toEqual([...needsYou].sort());
  });

  it('a bare event (oversize body) maps like its event with neutral fields', () => {
    expect(HOOK_EVENTS.map((event) => agentKindOf(bareHook(event) as HookFields))).toEqual([
      'session-start',
      'needs-you',
      null,
      'done',
      'failed',
      'failed',
      'helpers-start',
      'helpers-stop',
      'session-end',
    ]);
  });
});

describe('createSessionSlots: session id → opaque slot', () => {
  it('same session → same slot; another session → another; the slot never carries the id', () => {
    const slots = createSessionSlots();
    const a = slots.slotOf('session-a', 0, false);
    expect(slots.slotOf('session-a', 1_000, false)).toBe(a);
    const b = slots.slotOf('session-b', 2_000, false);
    expect(b).not.toBe(a);
    expect(a).not.toContain('session');
    expect(b).not.toBe(BARE_SLOT);
  });

  it('`__proto__`, `constructor` and `toString` are plain sessions with their own stable slots', () => {
    const slots = createSessionSlots();
    const ids = ['__proto__', 'constructor', 'toString'];
    const first = ids.map((id) => slots.slotOf(id, 0, false));
    expect(new Set(first).size).toBe(3);
    expect(ids.map((id) => slots.slotOf(id, 1, false))).toEqual(first);
    expect(slots.size).toBe(3);
  });

  it(`keeps at most DEV_SLOTS_MAX (${String(DEV_SLOTS_MAX)}) sessions, dropping the least recently seen`, () => {
    const slots = createSessionSlots();
    const first = slots.slotOf('s-0', 0, false);
    const second = slots.slotOf('s-1', 1, false);
    for (let i = 2; i < DEV_SLOTS_MAX; i += 1) slots.slotOf(`s-${String(i)}`, i, false);
    slots.slotOf('s-0', 100, false); // seen again: now the most recent
    slots.slotOf('s-new', 101, false); // one over the cap: s-1 (least recent) goes
    expect(slots.size).toBe(DEV_SLOTS_MAX);
    expect(slots.slotOf('s-0', 102, false)).toBe(first);
    expect(slots.slotOf('s-1', 103, false)).not.toBe(second);
  });

  it('forgets a session unseen for DEV_SLOT_TTL_MS, or stamped after now (clock stepped back)', () => {
    const slots = createSessionSlots();
    const a = slots.slotOf('a', 0, false);
    expect(slots.slotOf('a', DEV_SLOT_TTL_MS - 1, false)).toBe(a);
    const again = slots.slotOf('a', 2 * DEV_SLOT_TTL_MS, false);
    expect(again).not.toBe(a);
    const b = slots.slotOf('b', 5_000_000, false);
    expect(slots.slotOf('b', 0, false)).not.toBe(b);
  });

  it(`mints at most DEV_SLOT_MINT_RATE new slots (burst ${String(DEV_SLOT_MINT_RATE.burst)}, ${String(DEV_SLOT_MINT_RATE.perMin)}/min); the rest share BARE_SLOT`, () => {
    const slots = createSessionSlots();
    const minute = 60_000;
    const calls = 3 * DEV_SLOT_MINT_RATE.burst;
    const got = Array.from({ length: calls }, (_, i) => slots.slotOf(`rot-${String(i)}`, (i * minute) / calls, false));
    const minted = got.filter((slot) => slot !== BARE_SLOT);
    expect(minted.length).toBeLessThanOrEqual(DEV_SLOT_MINT_RATE.burst + DEV_SLOT_MINT_RATE.perMin);
    expect(new Set(minted).size).toBe(minted.length);
    expect(got).toContain(BARE_SLOT);
    // A session already known keeps its slot over the cap; the overflow is never mapped.
    const lastMinted = got.findLastIndex((slot) => slot !== BARE_SLOT);
    expect(slots.slotOf(`rot-${String(lastMinted)}`, minute, false)).toBe(got[lastMinted]);
    expect(slots.size).toBeLessThanOrEqual(DEV_SLOTS_MAX);
    // After a quiet minute, a new session gets its own slot again.
    expect(slots.slotOf('later', 3 * minute, false)).not.toBe(BARE_SLOT);
  });

  it('session end answers with the session slot, then forgets it', () => {
    const slots = createSessionSlots();
    const a = slots.slotOf('a', 0, false);
    expect(slots.slotOf('a', 1, true)).toBe(a);
    expect(slots.size).toBe(0);
    expect(slots.slotOf('a', 2, false)).not.toBe(a);
  });
});

describe('createHookSink', () => {
  const sink = () => {
    const signals: DevSignal[] = [];
    const vias: TokenVia[] = [];
    let now = 0;
    const hook = createHookSink({
      now: () => now,
      onSignal: (s, via) => {
        signals.push(s);
        vias.push(via);
      },
    });
    return {
      signals,
      vias,
      /** A call made with the stored token unless `via` says otherwise. */
      onHook: (fields: HookFields, via: TokenVia = 'manual') => {
        hook(fields, via);
      },
      at: (t: number) => {
        now = t;
      },
    };
  };

  it('hands each signal on with the via of its call (M4B-04)', () => {
    const { signals, vias, onHook } = sink();
    onHook(fields('session-start'), 'plugin');
    onHook(fields('stop'), 'manual');
    onHook(bareHook('stop'), 'plugin');
    expect(signals).toHaveLength(3);
    expect(vias).toEqual(['plugin', 'manual', 'plugin']);
  });

  it('one session: every signal on one slot; an ignored event sends nothing', () => {
    const { signals, onHook } = sink();
    onHook(fields('session-start'));
    onHook(fields('notification', { notification_type: 'auth_success' }));
    onHook(fields('post-tool-use-failure', { is_interrupt: true }));
    onHook(fields('stop'));
    expect(signals.map((s) => s.kind)).toEqual(['session-start', 'done']);
    const slots = signals.map((s) => (s.source === 'agent' ? s.slot : null));
    expect(slots[1]).toBe(slots[0]);
    expect(slots[0]).toMatch(/^s\d+$/);
  });

  it('30 failed hooks with a fresh session id each within a minute → at most ceil(60 s / floor) reactions and mood moves', () => {
    const { signals, onHook, at } = sink();
    const minute = 60_000;
    const t0 = 1_000;
    const times = Array.from({ length: 30 }, (_, i) => t0 + (i * minute) / 30);
    for (const [i, t] of times.entries()) {
      at(t);
      onHook(fields('post-tool-use-failure', { session_id: `rotating-${String(i)}`, is_interrupt: false }));
    }
    expect(signals).toHaveLength(times.length);
    const script = signals.map((signal, i): readonly [number, CoreEvent] => [times[i] ?? t0, { type: 'dev', signal }]);
    const core = makeCoreState({ wakeAt: null }, { seed: 7, character: makeCharacter([...ALL_ANIMS, 'worried']) });
    const run = drive(core, script, t0 + minute);
    const starts = new Set(
      run.log.flatMap(({ result: { state } }) =>
        state.behavior.kind === 'react' && state.behavior.reaction === 'agent.failed' ? [state.behavior.since] : [],
      ),
    );
    const moods = run.effects.filter((effect) => effect.type === 'PersistMood');
    expect(starts.size).toBeGreaterThan(0);
    expect(starts.size).toBeLessThanOrEqual(Math.ceil(minute / DEV_REACTIONS['agent.failed'].globalFloorMs));
    expect(moods).toHaveLength(starts.size);
  });

  it('a bare call goes to the shared bare slot and leaves the session slots alone', () => {
    const { signals, onHook } = sink();
    onHook(fields('session-start'));
    onHook(bareHook('stop'));
    onHook(bareHook('permission-request'));
    expect(signals.slice(1)).toEqual([
      { source: 'agent', kind: 'done', slot: BARE_SLOT },
      { source: 'agent', kind: 'needs-you', slot: BARE_SLOT },
    ]);
    expect(signals[0]).not.toMatchObject({ slot: BARE_SLOT });
  });
});

describe('hook POST on a real loopback server → StageController.devEvent → core', () => {
  const TOKEN = 'b'.repeat(43);
  const SECRETS = {
    session: 'sess-7f3a9c-secret',
    cwd: 'C:\\Users\\someone\\private-repo',
    tool: 'mcp__secretserver__leaky_tool',
    agent: 'secret-agent-type',
    text: 'PAYLOAD-TEXT-do-not-log',
  };
  let server: LocalServer | undefined;
  let stage: StageController | undefined;
  let logs: string[];

  beforeEach(() => {
    logs = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });
  });
  afterEach(async () => {
    stage?.dispose();
    await server?.close();
    vi.restoreAllMocks();
  });

  async function wire(): Promise<{ port: number; stage: StageController; frame: () => unknown }> {
    const r = rig({}, [stubPack('pixmates.maid', [...ALL_ANIMS, 'worried'])]);
    r.stage.attach(r.window.win);
    stage = r.stage;
    const onHook = createHookSink({
      now: () => Date.now(),
      onSignal: (signal) => {
        r.stage.devEvent(signal);
      },
    });
    server = await startLocalServer({
      port: 0,
      tokens: () => [{ token: TOKEN, via: 'manual' }],
      routes: () => createHookRoutes(onHook),
      limits: LOCAL_SERVER,
      now: () => Date.now(),
      log: (line) => logs.push(line),
    });
    return { port: server.port, stage: r.stage, frame: () => r.window.lastFrame() };
  }

  const post = (port: number, event: HookEvent, extra: Record<string, unknown> = {}) =>
    raw(
      { port, path: `/hook/${event}`, headers: goodHeaders(port, TOKEN) },
      JSON.stringify({
        hook_event_name: HOOK_EVENT_NAMES[event],
        session_id: SECRETS.session,
        cwd: SECRETS.cwd,
        transcript_path: `${SECRETS.cwd}\\transcript.jsonl`,
        message: SECRETS.text,
        ...extra,
      }),
    );

  it('PermissionRequest → 204 and the needs-you reaction: its anim and mark on stage', async () => {
    const { port, stage, frame } = await wire();
    expect(await post(port, 'permission-request', { tool_name: 'Bash' })).toEqual({ status: 204, body: '' });
    const behavior = stage.core?.behavior;
    expect(behavior?.kind === 'react' ? behavior.reaction : null).toBe('agent.needs-you');
    const row = DEV_REACTIONS['agent.needs-you'];
    expect(frame()).toMatchObject({ anim: row.anim, fx: [expect.objectContaining({ mark: row.mark })] });
  });

  it('a hidden character drops the signal', async () => {
    const { port, stage } = await wire();
    stage.setShown(false);
    expect(await post(port, 'stop')).toEqual({ status: 204, body: '' });
    expect(stage.core?.behavior.kind).toBe('hidden');
  });

  it('log capture: a full hook session leaves no session id, cwd, tool name or payload text in any log line', async () => {
    const { port, stage } = await wire();
    const session: [HookEvent, Record<string, unknown>][] = [
      ['session-start', { source: 'startup', model: SECRETS.text }],
      ['permission-request', { tool_name: SECRETS.tool, tool_input: { command: SECRETS.text } }],
      ['notification', { notification_type: 'permission_prompt', title: SECRETS.text }],
      ['subagent-start', { agent_type: SECRETS.agent }],
      ['post-tool-use-failure', { tool_name: SECRETS.tool, error: SECRETS.text, is_interrupt: false }],
      ['subagent-stop', { agent_type: SECRETS.agent, last_assistant_message: SECRETS.text }],
      ['stop-failure', { error: 'server_error', error_details: SECRETS.text }],
      ['stop', { last_assistant_message: SECRETS.text }],
      ['session-end', { reason: SECRETS.text }],
    ];
    for (const [event, extra] of session) expect(await post(port, event, extra)).toMatchObject({ status: 204 });
    // An oversize body (drained unread → the event without fields) and a refused one (wrong event name).
    expect(await post(port, 'stop', { padding: SECRETS.text.repeat(HOOK_BODY_MAX / 8) })).toMatchObject({
      status: 204,
    });
    expect(await post(port, 'stop', { hook_event_name: SECRETS.text })).toMatchObject({ status: 204 });
    // A refused call (bad token) is logged as route + status: proof the capture sees the listener's lines.
    const refused = await raw(
      { port, path: '/hook/stop', headers: { ...goodHeaders(port, 'c'.repeat(43)), 'X-Session': SECRETS.session } },
      JSON.stringify({ hook_event_name: 'Stop', session_id: SECRETS.session, cwd: SECRETS.cwd }),
    );
    expect(refused).toMatchObject({ status: 401 });
    expect(stage.core).toBeDefined();
    expect(logs).toContain('[companion] /hook/stop 401');
    const all = logs.join('\n');
    for (const secret of Object.values(SECRETS)) expect(all).not.toContain(secret);
    expect(all).not.toContain('private-repo');
    expect(all).not.toContain(TOKEN);
  });
});
