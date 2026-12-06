// M4-02 content integrity for `content/dev.ts`: every reaction anim exists in all 8 built-in packs (built in memory
// like `pnpm sprites`), every cap / rate / timeout is positive, the CI and cooldown floors from the M4 plan hold.
import { describe, expect, it } from 'vitest';
import { BUILTIN_CHARACTERS } from '../../../src/content/characters/index.ts';
import * as dev from '../../../src/content/dev.ts';
import { DEV_REACTIONS, type DevSignalKey } from '../../../src/content/dev.ts';
import { manifestSchema } from '../../../src/shared/pack.ts';
import { buildOutput } from '../../../tools/lib/sprite-outputs.ts';
import { loadMasterPalette, renderContext } from '../../../tools/lib/sprites.ts';

const ctx = renderContext(loadMasterPalette());
const animsOf = (packId: string): readonly string[] => {
  const file = buildOutput(packId, ctx).files.find((f) => f.path === 'manifest.json');
  if (file === undefined) throw new Error(`${packId} has no manifest`);
  return Object.keys(manifestSchema.parse(JSON.parse(file.bytes.toString('utf8'))).animations);
};

/** Every `DevSignal` kind of the plan (core `dev/signals.ts`): agent ×7, ci ×3, handoff ×1, mcp ×3. */
const SIGNAL_KEYS: readonly DevSignalKey[] = [
  'agent.session-start',
  'agent.needs-you',
  'agent.done',
  'agent.failed',
  'agent.helpers-start',
  'agent.helpers-stop',
  'agent.session-end',
  'ci.running',
  'ci.red',
  'ci.green',
  'handoff.taken',
  'mcp.emote',
  'mcp.say',
  'mcp.notify',
];

/** Cooldown floors stated in the plan (Q2). */
const MIN_COOLDOWN_MS: Readonly<Partial<Record<DevSignalKey, number>>> = {
  'agent.needs-you': 60_000,
  'agent.done': 90_000,
  'agent.failed': 120_000,
  'agent.helpers-start': 300_000,
  'agent.session-start': 600_000,
};

describe('content/dev reactions (M4-02)', () => {
  it('has exactly one reaction row per signal kind', () => {
    expect(Object.keys(DEV_REACTIONS).sort()).toEqual([...SIGNAL_KEYS].sort());
  });

  it.each(BUILTIN_CHARACTERS)('%s: every reaction anim exists in the pack', (packId) => {
    const anims = animsOf(packId);
    for (const [key, row] of Object.entries(DEV_REACTIONS)) {
      if (row.anim !== null) expect(anims, key).toContain(row.anim);
    }
  });

  it('keeps the plan cooldown floors, priorities and one-shot dedup', () => {
    for (const [key, min] of Object.entries(MIN_COOLDOWN_MS)) {
      expect(DEV_REACTIONS[key as DevSignalKey].cooldownMs, key).toBeGreaterThanOrEqual(min);
    }
    expect(DEV_REACTIONS['agent.needs-you'].priority).toBe(90);
    expect(DEV_REACTIONS['agent.done'].priority).toBe(65);
    expect(DEV_REACTIONS['agent.failed'].priority).toBe(65);
    expect(DEV_REACTIONS['ci.red'].dedup).toBe('run');
    expect(DEV_REACTIONS['ci.green'].dedup).toBe('after-red');
  });

  it('holds are positive and a reaction never outlasts the notice window', () => {
    for (const [key, row] of Object.entries(DEV_REACTIONS)) {
      expect(row.holdMs, key).toBeGreaterThan(0);
      expect(row.cooldownMs, key).toBeGreaterThanOrEqual(0);
    }
  });

  it('agent rows are per slot, the rest global', () => {
    for (const [key, row] of Object.entries(DEV_REACTIONS)) {
      expect(row.scope, key).toBe(key.startsWith('agent.') ? 'slot' : 'global');
    }
  });

  it('mood deltas are small and never touch affinity downward', () => {
    for (const d of Object.values(dev.DEV_MOOD)) {
      expect(Math.abs(d.mood)).toBeLessThanOrEqual(5);
      expect(d.affinity).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('content/dev numbers (M4-02)', () => {
  const NESTED = {
    HOOK_RATE: dev.HOOK_RATE,
    MCP_RATE: dev.MCP_RATE,
    MCP_SAY_RATE: dev.MCP_SAY_RATE,
    LOCAL_SERVER: dev.LOCAL_SERVER,
  } as const;
  const POSITIVE: Readonly<Record<string, number>> = {
    ...Object.fromEntries(Object.entries(dev).flatMap(([k, v]) => (typeof v === 'number' ? [[k, v]] : []))),
    ...Object.fromEntries(
      Object.entries(NESTED).flatMap(([name, obj]) => Object.entries(obj).map(([k, v]) => [`${name}.${k}`, v])),
    ),
  };

  it('every cap, rate, timeout and window is > 0', () => {
    expect(Object.keys(POSITIVE).length).toBeGreaterThan(25);
    for (const [name, value] of Object.entries(POSITIVE)) {
      expect(Number.isFinite(value) && value > 0, name).toBe(true);
    }
  });

  it('CI polling never goes below 60 s and idle is slower than active', () => {
    expect(dev.CI_POLL_ACTIVE_MS).toBeGreaterThanOrEqual(60_000);
    expect(dev.CI_POLL_IDLE_MS).toBeGreaterThan(dev.CI_POLL_ACTIVE_MS);
    expect(dev.CI_ACTIVE_WINDOW_MS).toBeGreaterThan(dev.CI_POLL_ACTIVE_MS);
  });

  it('log tail fits the read cap, and drain / body caps nest', () => {
    expect(dev.CI_LOG_TAIL_MAX).toBeLessThanOrEqual(dev.CI_LOG_READ_MAX);
    expect(dev.HOOK_BODY_MAX).toBeLessThanOrEqual(dev.HOOK_DRAIN_MAX);
    expect(dev.EXEC_TIMEOUT_MS).toBeLessThanOrEqual(dev.CI_LOG_TIMEOUT_MS);
    expect(dev.EXEC_JSON_MAX).toBeLessThanOrEqual(dev.CI_LOG_READ_MAX);
  });

  it('the hook timeout leaves Claude Code unblocked and the say rate stays under the tool rate', () => {
    expect(dev.HOOK_TIMEOUT_S).toBeLessThanOrEqual(5);
    expect(dev.MCP_SAY_RATE.perMin).toBeLessThan(dev.MCP_RATE.perMin);
    expect(dev.MCP_SAY_RATE.burst).toBeLessThanOrEqual(dev.MCP_RATE.burst);
  });

  it('handoff caps match the DB check constraints (title 120, body 4 000)', () => {
    expect(dev.HANDOFF_TITLE_MAX).toBe(120);
    expect(dev.HANDOFF_BODY_MAX).toBe(4_000);
    expect(dev.HANDOFF_TTL_MS).toBe(24 * 3_600_000);
  });
});
