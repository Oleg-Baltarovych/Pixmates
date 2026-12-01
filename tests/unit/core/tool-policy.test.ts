import { describe, expect, it } from 'vitest';
import { MCP_LIMITS } from '../../../src/content/ai.ts';
import { decideToolCall, type ToolCallInput } from '../../../src/core/tools/policy.ts';

// ADR 013 §3 (trust model, taint rule, limits) and plan M2 Design → Core: every branch of the tool-call policy.

const NOW = 5_000_000;
const MINUTE_MS = 60_000;

/** An MCP `auto` call to a read-only tool of server `cal` in a later step of a clean turn: the one case that runs. */
const mcp = (over: Partial<Extract<ToolCallInput, { source: 'mcp' }>> = {}): ToolCallInput => ({
  source: 'mcp',
  serverId: 'cal',
  mode: 'auto',
  readOnly: true,
  destructive: false,
  taint: [],
  firstStep: false,
  callsThisTurn: 0,
  serverCallTimes: [],
  now: NOW,
  ...over,
});

/** `n` calls to the server inside the last minute, oldest first. */
const recentCalls = (n: number): number[] => Array.from({ length: n }, (_, i) => NOW - n + i);

describe('decideToolCall — built-in tools', () => {
  it('runs a built-in tool without confirmation, even in a tainted later step', () => {
    expect(decideToolCall({ source: 'builtin', taint: [{ kind: 'external' }], firstStep: false, now: NOW })).toEqual({
      kind: 'run',
    });
  });
});

describe('decideToolCall — MCP tool modes', () => {
  it('runs an auto tool the server marks read-only', () => {
    expect(decideToolCall(mcp())).toEqual({ kind: 'run' });
  });

  it('denies a tool that is off', () => {
    expect(decideToolCall(mcp({ mode: 'off' }))).toEqual({ kind: 'deny', reason: 'tool-off' });
  });

  it('asks for every call of an ask tool, read-only or not', () => {
    expect(decideToolCall(mcp({ mode: 'ask' }))).toEqual({ kind: 'ask', reason: 'mode-ask' });
    expect(decideToolCall(mcp({ mode: 'ask', readOnly: false }))).toEqual({ kind: 'ask', reason: 'mode-ask' });
  });
});

describe('decideToolCall — server hints never let a write run unconfirmed', () => {
  it('asks when an auto tool is not marked read-only', () => {
    expect(decideToolCall(mcp({ readOnly: false }))).toEqual({ kind: 'ask', reason: 'not-read-only' });
  });

  it('asks when an auto tool is marked destructive, even if it also claims read-only', () => {
    expect(decideToolCall(mcp({ destructive: true }))).toEqual({ kind: 'ask', reason: 'destructive' });
    expect(decideToolCall(mcp({ readOnly: false, destructive: true }))).toEqual({ kind: 'ask', reason: 'destructive' });
  });
});

describe('decideToolCall — taint (lethal-trifecta guard)', () => {
  it('downgrades auto to ask after another server’s result entered the turn', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'mcp-result', serverId: 'github' }] }))).toEqual({
      kind: 'ask',
      reason: 'tainted',
    });
  });

  it('downgrades auto to ask after external untrusted text (clipboard, title, hook payload) entered the turn', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'external' }] }))).toEqual({ kind: 'ask', reason: 'tainted' });
  });

  it('keeps auto for the same server whose result tainted the turn', () => {
    expect(decideToolCall(mcp({ taint: [{ kind: 'mcp-result', serverId: 'cal' }] }))).toEqual({ kind: 'run' });
  });

  it('downgrades when any one source is foreign, whatever the order', () => {
    const taint = [
      { kind: 'mcp-result', serverId: 'cal' },
      { kind: 'mcp-result', serverId: 'github' },
    ] as const;
    expect(decideToolCall(mcp({ taint: [...taint] }))).toEqual({ kind: 'ask', reason: 'tainted' });
    expect(decideToolCall(mcp({ taint: [...taint].reverse() }))).toEqual({ kind: 'ask', reason: 'tainted' });
  });

  it('does not taint first-step calls with results of their parallel siblings', () => {
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'mcp-result', serverId: 'github' }] }))).toEqual({
      kind: 'run',
    });
  });

  it('still taints first-step calls when untrusted text came in with the turn (clipboard attachment)', () => {
    expect(decideToolCall(mcp({ firstStep: true, taint: [{ kind: 'external' }] }))).toEqual({
      kind: 'ask',
      reason: 'tainted',
    });
  });

  it('never upgrades: taint does not touch an ask or off tool', () => {
    const taint = [{ kind: 'external' }] as const;
    expect(decideToolCall(mcp({ mode: 'ask', taint: [...taint] }))).toEqual({ kind: 'ask', reason: 'mode-ask' });
    expect(decideToolCall(mcp({ mode: 'off', taint: [...taint] }))).toEqual({ kind: 'deny', reason: 'tool-off' });
  });
});

describe('decideToolCall — per-turn cap', () => {
  it('allows the last MCP call under the turn cap and denies the next', () => {
    expect(decideToolCall(mcp({ callsThisTurn: MCP_LIMITS.callsPerTurn - 1 }))).toEqual({ kind: 'run' });
    expect(decideToolCall(mcp({ callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual({
      kind: 'deny',
      reason: 'turn-cap',
    });
  });

  it('denies over the cap instead of asking, so the user is not asked for a call that cannot run', () => {
    expect(decideToolCall(mcp({ mode: 'ask', callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual({
      kind: 'deny',
      reason: 'turn-cap',
    });
  });

  it('reports an off tool as off, not as over the cap', () => {
    expect(decideToolCall(mcp({ mode: 'off', callsThisTurn: MCP_LIMITS.callsPerTurn }))).toEqual({
      kind: 'deny',
      reason: 'tool-off',
    });
  });
});

describe('decideToolCall — per-server rate', () => {
  it('allows the last call under the per-server minute rate and denies the next', () => {
    expect(decideToolCall(mcp({ serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin - 1) }))).toEqual({
      kind: 'run',
    });
    expect(decideToolCall(mcp({ serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin) }))).toEqual({
      kind: 'deny',
      reason: 'server-rate',
    });
  });

  it('counts only the calls of the last minute, by `now`', () => {
    const old = Array.from({ length: MCP_LIMITS.callsPerServerPerMin }, (_, i) => NOW - MINUTE_MS - i);
    expect(decideToolCall(mcp({ serverCallTimes: old }))).toEqual({ kind: 'run' });
    const edge = recentCalls(MCP_LIMITS.callsPerServerPerMin - 1).concat(NOW - MINUTE_MS + 1);
    expect(decideToolCall(mcp({ serverCallTimes: edge }))).toEqual({ kind: 'deny', reason: 'server-rate' });
  });

  it('applies to ask tools too', () => {
    expect(decideToolCall(mcp({ mode: 'ask', serverCallTimes: recentCalls(MCP_LIMITS.callsPerServerPerMin) }))).toEqual(
      { kind: 'deny', reason: 'server-rate' },
    );
  });

  it('ignores timestamps from the future (clock skew is not a call in the window)', () => {
    const future = Array.from({ length: MCP_LIMITS.callsPerServerPerMin }, (_, i) => NOW + 1 + i);
    expect(decideToolCall(mcp({ serverCallTimes: future }))).toEqual({ kind: 'run' });
  });
});

describe('decideToolCall — caps are MCP-only', () => {
  it('a built-in call has no MCP turn cap or server rate to hit', () => {
    // Built-in turns are bounded by `STEP_CAP.builtin` (the AI SDK stop condition), not by per-call caps.
    expect(decideToolCall({ source: 'builtin', taint: [], firstStep: true, now: NOW })).toEqual({ kind: 'run' });
  });
});

describe('decideToolCall — invalid input never throws', () => {
  it('denies a negative or fractional call count as malformed', () => {
    expect(decideToolCall(mcp({ callsThisTurn: -1 }))).toEqual({ kind: 'deny', reason: 'invalid' });
    expect(decideToolCall(mcp({ callsThisTurn: 1.5 }))).toEqual({ kind: 'deny', reason: 'invalid' });
  });

  it('denies a non-finite `now` as malformed', () => {
    expect(decideToolCall(mcp({ now: Number.NaN }))).toEqual({ kind: 'deny', reason: 'invalid' });
  });
});
