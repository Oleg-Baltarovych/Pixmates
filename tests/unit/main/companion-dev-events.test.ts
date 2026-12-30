// M4-24 code review of batch C: the dev companion's hook / MCP events and `get_handoff` takes (`dev-events.ts`). At
// quit `close()` runs first and the chat, tools and stage are disposed right after, while the listener drains for up
// to `LOCAL_SERVER_CLOSE_MAX_MS`: a call already in flight must reach neither the stage nor the chat (nor the DB).
import { describe, expect, it, vi } from 'vitest';
import { DEV_VIA_BOTH_WINDOW_MS } from '../../../src/content/dev.ts';
import type { DevSignal } from '../../../src/core/dev/signals.ts';
import { createDevEvents } from '../../../src/main/companion/dev-events.ts';
import type { TakenHandoff } from '../../../src/main/storage/db.ts';

const AGENT: DevSignal = { source: 'agent', kind: 'done', slot: 's1' };
const SAY: DevSignal = { source: 'mcp', kind: 'say' };
const TAKEN: TakenHandoff = { id: 7, title: 't', body: 'b', createdAt: 1, tainted: false };

function rig() {
  let wall = 1_000;
  const deps = {
    stage: { devEvent: vi.fn() },
    chat: { handoff: vi.fn() },
    handoffs: { takeOldest: vi.fn((): TakenHandoff | null => TAKEN) },
    agent: vi.fn(),
    changed: vi.fn(),
    wallNow: () => wall,
  };
  const events = createDevEvents(deps);
  return {
    deps,
    events,
    setWall: (ms: number) => {
      wall = ms;
    },
  };
}

describe('dev events', () => {
  it('a hook event goes to the stage, keeps the watcher active and records the agent at the injected wall clock', () => {
    const r = rig();
    r.setWall(5_000);
    r.events.onEvent(AGENT, 'hook', 'plugin');
    expect(r.deps.stage.devEvent).toHaveBeenCalledWith(AGENT);
    expect(r.deps.agent).toHaveBeenCalledOnce();
    expect(r.events.lastAgent()).toEqual({ kind: 'done', at: 5_000 });
    expect(r.events.lastEventAt()).toBe(5_000);
    expect(r.deps.changed).toHaveBeenCalledOnce();
  });

  it('an MCP event goes to the stage but is not an agent event', () => {
    const r = rig();
    r.events.onEvent(SAY, 'mcp', 'manual');
    expect(r.deps.stage.devEvent).toHaveBeenCalledWith(SAY);
    expect(r.deps.agent).not.toHaveBeenCalled();
    expect(r.events.lastAgent()).toBeNull();
    expect(r.events.lastEventAt()).toBe(1_000);
  });

  it('a take hands the row over and tells the chat its card was taken', () => {
    const r = rig();
    expect(r.events.takeOldest(3)).toBe(TAKEN);
    expect(r.deps.handoffs.takeOldest).toHaveBeenCalledWith(3);
    expect(r.deps.chat.handoff).toHaveBeenCalledWith({ state: 'taken', handoffId: 7 });
    expect(r.deps.changed).toHaveBeenCalledOnce();
  });

  it('after close() an in-flight event or take reaches neither the stage, the chat nor the DB', () => {
    const r = rig();
    r.events.close();
    r.events.onEvent(AGENT, 'hook', 'plugin');
    r.events.onEvent(SAY, 'mcp', 'manual');
    expect(r.events.takeOldest(3)).toBeNull();
    expect(r.deps.stage.devEvent).not.toHaveBeenCalled();
    expect(r.deps.chat.handoff).not.toHaveBeenCalled();
    expect(r.deps.handoffs.takeOldest).not.toHaveBeenCalled();
    expect(r.deps.agent).not.toHaveBeenCalled();
    expect(r.deps.changed).not.toHaveBeenCalled();
    expect(r.events.claudeCode()).toEqual({ last: null, both: false });
  });
});

// Plan M4b Design (c) / criterion 7: which credential the last event used, and «both» when the plugin and the manual
// config both sent events within `DEV_VIA_BOTH_WINDOW_MS` of each other (double events).
describe('dev events: via and both', () => {
  it('no event yet: no last, not both', () => {
    expect(rig().events.claudeCode()).toEqual({ last: null, both: false });
  });

  it('the last event of either kind (hook or MCP) carries its via and wall time', () => {
    const r = rig();
    r.setWall(2_000);
    r.events.onEvent(AGENT, 'hook', 'plugin');
    expect(r.events.claudeCode()).toEqual({ last: { at: 2_000, via: 'plugin' }, both: false });
    r.setWall(3_000);
    r.events.onEvent(SAY, 'mcp', 'plugin');
    expect(r.events.claudeCode()).toEqual({ last: { at: 3_000, via: 'plugin' }, both: false });
  });

  it('plugin and manual within the window → both; the latest via is the last', () => {
    const r = rig();
    r.setWall(10_000);
    r.events.onEvent(AGENT, 'hook', 'plugin');
    r.setWall(10_000 + DEV_VIA_BOTH_WINDOW_MS);
    r.events.onEvent(SAY, 'mcp', 'manual');
    expect(r.events.claudeCode()).toEqual({ last: { at: 10_000 + DEV_VIA_BOTH_WINDOW_MS, via: 'manual' }, both: true });
  });

  it('further apart than the window → not both; a later event of the old via brings it back', () => {
    const r = rig();
    r.setWall(10_000);
    r.events.onEvent(AGENT, 'hook', 'manual');
    const later = 10_000 + DEV_VIA_BOTH_WINDOW_MS + 1;
    r.setWall(later);
    r.events.onEvent(AGENT, 'hook', 'plugin');
    expect(r.events.claudeCode()).toEqual({ last: { at: later, via: 'plugin' }, both: false });
    r.setWall(later + 5);
    r.events.onEvent(AGENT, 'hook', 'manual');
    expect(r.events.claudeCode().both).toBe(true);
  });

  it('only one via, however many events: never both', () => {
    const r = rig();
    for (let i = 0; i < 5; i += 1) {
      r.setWall(1_000 + i);
      r.events.onEvent(AGENT, 'hook', 'manual');
    }
    expect(r.events.claudeCode()).toEqual({ last: { at: 1_004, via: 'manual' }, both: false });
  });
});
