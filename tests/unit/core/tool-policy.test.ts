import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, MCP_LIMITS, type BuiltinToolId } from '../../../src/content/ai.ts';
import {
  decideToolCall,
  toolHints,
  type McpCall,
  type TaintSource,
  type ToolMode,
} from '../../../src/core/tools/policy.ts';

// ADR 013 §3 / §5 as amended by D-43 (trust model, fail-closed hints, taint rule, limits) and plan M2 Design → Core:
// every branch of the tool-call policy.

const NOW = 5_000_000;
const MINUTE_MS = 60_000;

/** Annotations of a closed-world tool the server marks read-only: the only shape `auto` may run unconfirmed. */
const READ_ONLY_CLOSED = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

/** An MCP `auto` call to a read-only closed-world tool of server `cal` in a later step of a clean turn: it runs. */
const mcp = (over: Partial<McpCall> = {}): McpCall => ({
  source: 'mcp',
  serverId: 'cal',
  mode: 'auto',
  annotations: READ_ONLY_CLOSED,
  taint: [],
  firstStep: false,
  callsThisTurn: 0,
  serverCallTimes: [],
  now: NOW,
  ...over,
});

/** `n` calls to the server inside the last minute, oldest first. */
const recentCalls = (n: number): number[] => Array.from({ length: n }, (_, i) => NOW - n + i);

/** Values a corrupt settings file or a buggy caller could pass despite the types (built at runtime, not literals). */
const corruptMode = (raw: string): ToolMode => raw as ToolMode; // string → its own literal subtype: a deliberate corrupt value
const corruptTaint = (raw: { kind: string }): TaintSource => raw as TaintSource; // same: a kind outside the union
const corruptTool = (raw: string): BuiltinToolId => raw as BuiltinToolId; // same: an id outside BUILTIN_TOOLS

const RUN = { kind: 'run' } as const;
const ask = (reason: string) => ({ kind: 'ask', reason });
const deny = (reason: string) => ({ kind: 'deny', reason });

describe('decideToolCall — built-in tools', () => {
  it('runs a built-in tool without confirmation (built-ins are read-only or in-app actions)', () => {
    for (const tool of BUILTIN_TOOLS) expect(decideToolCall({ source: 'builtin', tool, taint: [] })).toEqual(RUN);
  });

  it('runs the read-only built-ins in a tainted step too', () => {
    for (const tool of BUILTIN_TOOLS.filter((t) => t !== 'remember_fact')) {
      expect(decideToolCall({ source: 'builtin', tool, taint: [{ kind: 'external' }] })).toEqual(RUN);
    }
  });

  it('refuses remember_fact in a tainted step, whatever the source (run-time backstop of toolsAfter)', () => {
    const sources: TaintSource[] = [
      { kind: 'external' },
      { kind: 'history', serverId: 'cal' },
      { kind: 'mcp-result', serverId: 'cal' },
      corruptTaint({ kind: 'window-title' }),
    ];
    for (const source of sources) {
      expect(decideToolCall({ source: 'builtin', tool: 'remember_fact', taint: [source] })).toEqual(
        deny('tainted-memory'),
      );
    }
  });

  it('denies an unknown built-in id as invalid', () => {
    expect(decideToolCall({ source: 'builtin', tool: corruptTool('run_shell'), taint: [] })).toEqual(deny('invalid'));
  });
});

describe('toolHints — MCP annotation defaults, read fail-closed', () => {
  it('reads an explicit read-only, non-destructive, closed-world tool as such', () => {
    expect(toolHints(READ_ONLY_CLOSED)).toEqual({ readOnly: true, destructive: false, openWorld: false });
  });

  it('applies the MCP defaults to a tool with no annotations: writable, destructive, open-world', () => {
    expect(toolHints({})).toEqual({ readOnly: false, destructive: true, openWorld: true });
  });

  it('treats a read-only tool without destructiveHint as not destructive (the default applies only to writers)', () => {
    expect(toolHints({ readOnlyHint: true })).toEqual({ readOnly: true, destructive: false, openWorld: true });
  });

  it('keeps a writer non-destructive only when the server says destructiveHint: false', () => {
    expect(toolHints({ readOnlyHint: false, destructiveHint: false }).destructive).toBe(false);
    expect(toolHints({ readOnlyHint: false }).destructive).toBe(true);
  });

  it('honours destructiveHint: true even on a read-only claim', () => {
    expect(toolHints({ readOnlyHint: true, destructiveHint: true }).destructive).toBe(true);
  });

  it('accepts only real booleans: string or number hints fall back to the closed default', () => {
    expect(toolHints({ readOnlyHint: 'true', destructiveHint: 0, openWorldHint: 'false' })).toEqual({
      readOnly: false,
      destructive: true,
      openWorld: true,
    });
  });
});

describe('decideToolCall — MCP tool modes', () => {
  it('runs an auto tool the server marks read-only', () => {
    expect(decideToolCall(mcp())).toEqual(RUN);
  });

  it('denies a tool that is off', () => {
    expect(decideToolCall(mcp({ mode: 'off' }))).toEqual(deny('tool-off'));
  });

  it('asks for every call of an ask tool, read-only or not', () => {
    expect(decideToolCall(mcp({ mode: 'ask' }))).toEqual(ask('mode-ask'));
    expect(decideToolCall(mcp({ mode: 'ask', annotations: {} }))).toEqual(ask('mode-ask'));
  });

  it('reports a destructive tool in ask mode as mode-ask (ask mode is checked first)', () => {
    expect(decideToolCall(mcp({ mode: 'ask', annotations: { destructiveHint: true } }))).toEqual(ask('mode-ask'));
  });
});

describe('decideToolCall — server hints never let a write run unconfirmed', () => {
  it('asks when an auto tool is explicitly not read-only and not destructive', () => {
    expect(decideToolCall(mcp({ annotations: { readOnlyHint: false, destructiveHint: false } }))).toEqual(
      ask('not-read-only'),
    );
  });

  it('asks as destructive when an auto tool has no annotations (MCP defaults)', () => {
    expect(decideToolCall(mcp({ annotations: {} }))).toEqual(ask('destructive'));
  });

  it('asks when an auto tool is marked destructive, even if it also claims read-only', () => {
    expect(decideToolCall(mcp({ annotations: { ...READ_ONLY_CLOSED, destructiveHint: true } }))).toEqual(
      ask('destructive'),
    );
  });

  it('fails closed on a corrupt readOnlyHint ("true" as a string)', () => {
    const annotations = { readOnlyHint: 'true', destructiveHint: false, openWorldHint: false };
    expect(decideToolCall(mcp({ annotations }))).toEqual(ask('not-read-only'));
  });
});

describe('decideToolCall — taint (lethal-trifecta guard)', () => {
  it('downgrades auto to ask after another server’s result entered the turn', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'mcp-result', serverId: 'github' }] }))).toEqual(ask('tainted'));
  });

  it('downgrades auto to ask after external untrusted text (clipboard, title, hook payload) entered the turn', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'external' }] }))).toEqual(ask('tainted'));
  });

  it('runs a closed-world tool after its own server’s result', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'mcp-result', serverId: 'cal' }] }))).toEqual(RUN);
  });

  it('asks for an open-world tool after its own server’s result (it could carry the data out)', () => {
    const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    expect(decideToolCall(mcp({ annotations, taint: [{ kind: 'mcp-result', serverId: 'cal' }] }))).toEqual(
      ask('tainted'),
    );
  });

  it('treats a tool without openWorldHint as open-world', () => {
    const annotations = { readOnlyHint: true, destructiveHint: false };
    expect(decideToolCall(mcp({ annotations, taint: [{ kind: 'mcp-result', serverId: 'cal' }] }))).toEqual(
      ask('tainted'),
    );
  });

  it('runs a closed-world tool with only its own server’s history; asks for an open-world one', () => {
    const taint = [{ kind: 'history', serverId: 'cal' }] as const;
    expect(decideToolCall(mcp({ taint: [...taint] }))).toEqual(RUN);
    const openWorld = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    expect(decideToolCall(mcp({ annotations: openWorld, taint: [...taint] }))).toEqual(ask('tainted'));
  });

  it('downgrades after another server’s result kept in history', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'history', serverId: 'github' }] }))).toEqual(ask('tainted'));
  });

  it('downgrades when same-server taint is joined by external text', () => {
    const taint: TaintSource[] = [{ kind: 'mcp-result', serverId: 'cal' }, { kind: 'external' }];
    expect(decideToolCall(mcp({ taint }))).toEqual(ask('tainted'));
  });

  it('downgrades when any one source is foreign, whatever the order', () => {
    const taint: TaintSource[] = [
      { kind: 'mcp-result', serverId: 'cal' },
      { kind: 'mcp-result', serverId: 'github' },
    ];
    expect(decideToolCall(mcp({ taint }))).toEqual(ask('tainted'));
    expect(decideToolCall(mcp({ taint: [...taint].reverse() }))).toEqual(ask('tainted'));
  });

  it('taints first-step calls with external text and with history: the first step exempts nothing', () => {
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'external' }] }))).toEqual(ask('tainted'));
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'history', serverId: 'github' }] }))).toEqual(
      ask('tainted'),
    );
  });

  it('counts an unknown taint kind as tainting', () => {
    expect(decideToolCall(mcp({ taint: [corruptTaint({ kind: 'clipboard-v2' })] }))).toEqual(ask('tainted'));
  });

  it('never upgrades: taint does not touch an ask or off tool', () => {
    const taint: TaintSource[] = [{ kind: 'external' }];
    expect(decideToolCall(mcp({ mode: 'ask', taint }))).toEqual(ask('mode-ask'));
    expect(decideToolCall(mcp({ mode: 'off', taint }))).toEqual(deny('tool-off'));
  });
});

describe('decideToolCall — per-turn cap', () => {
  it('allows the last MCP call under the turn cap and denies the next', () => {
    expect(decideToolCall(mcp({ callsThisTurn: MCP_LIMITS.callsPerTurn - 1 }))).toEqual(RUN);
    expect(decideToolCall(mcp({ callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual(deny('turn-cap'));
  });

  it('denies over the cap instead of asking, so the user is not asked for a call that cannot run', () => {
    expect(decideToolCall(mcp({ mode: 'ask', callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual(deny('turn-cap'));
  });

  it('reports an off tool as off, not as over the cap', () => {
    expect(decideToolCall(mcp({ mode: 'off', callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual(deny('tool-off'));
  });

  it('reports the turn cap before the server rate when both are exceeded', () => {
    const over = {
      callsThisTurn: MCP_LIMITS.callsPerTurn,
      serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin),
    };
    expect(decideToolCall(mcp(over))).toEqual(deny('turn-cap'));
  });
});

describe('decideToolCall — per-server rate', () => {
  it('allows the last call under the per-server minute rate and denies the next', () => {
    expect(decideToolCall(mcp({ serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin - 1) }))).toEqual(RUN);
    expect(decideToolCall(mcp({ serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin) }))).toEqual(
      deny('server-rate'),
    );
  });

  it('counts only the calls of the last minute, by `now`', () => {
    const old = Array.from({ length: MCP_LIMITS.callsPerServerPerMin }, (_, i) => NOW - MINUTE_MS - i);
    expect(decideToolCall(mcp({ serverCallTimes: old }))).toEqual(RUN);
    const edge = recentCalls(MCP_LIMITS.callsPerServerPerMin - 1).concat(NOW - MINUTE_MS + 1);
    expect(decideToolCall(mcp({ serverCallTimes: edge }))).toEqual(deny('server-rate'));
  });

  it('applies to ask tools too', () => {
    expect(decideToolCall(mcp({ mode: 'ask', serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin) }))).toEqual(
      deny('server-rate'),
    );
  });

  it('counts future and non-finite entries as calls (fail closed)', () => {
    const under = recentCalls(MCP_LIMITS.callsPerServerPerMin - 1);
    expect(decideToolCall(mcp({ serverCallTimes: under.concat(NOW + 1) }))).toEqual(deny('server-rate'));
    expect(decideToolCall(mcp({ serverCallTimes: under.concat(Number.NaN) }))).toEqual(deny('server-rate'));
    expect(decideToolCall(mcp({ serverCallTimes: under.concat(Number.NEGATIVE_INFINITY) }))).toEqual(
      deny('server-rate'),
    );
  });
});

describe('decideToolCall — invalid input never throws and is denied first', () => {
  it('denies a negative or fractional call count as malformed', () => {
    expect(decideToolCall(mcp({ callsThisTurn: -1 }))).toEqual(deny('invalid'));
    expect(decideToolCall(mcp({ callsThisTurn: 1.5 }))).toEqual(deny('invalid'));
  });

  it('denies a non-finite `now` as malformed', () => {
    expect(decideToolCall(mcp({ now: Number.NaN }))).toEqual(deny('invalid'));
    expect(decideToolCall(mcp({ now: Number.POSITIVE_INFINITY }))).toEqual(deny('invalid'));
  });

  it('denies a corrupt mode string instead of treating it as auto', () => {
    expect(decideToolCall(mcp({ mode: corruptMode('always') }))).toEqual(deny('invalid'));
  });

  it('denies an empty serverId', () => {
    expect(decideToolCall(mcp({ serverId: '' }))).toEqual(deny('invalid'));
  });

  it('denies an mcp-result in the first step: no step-0 result can exist by construction', () => {
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'mcp-result', serverId: 'github' }] }))).toEqual(
      deny('invalid'),
    );
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'mcp-result', serverId: 'cal' }] }))).toEqual(
      deny('invalid'),
    );
  });

  it('reports invalid before off', () => {
    expect(decideToolCall(mcp({ mode: 'off', callsThisTurn: -1 }))).toEqual(deny('invalid'));
  });
});
