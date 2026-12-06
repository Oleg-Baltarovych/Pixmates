// Dev notices in quiet hours (plan M4-04, SPEC §4.1 / §7 Q9): every notice — character lines, CI red, handoff
// taken, agent quotes and notifications — waits out quiet hours (dropped, not queued); the body reaction still plays.
// Quiet hours come from content until the M5 settings (`THROTTLE.quietHours`), so this file sets a window there.
import { describe, expect, it, vi } from 'vitest';
import { THROTTLE } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { isQuietHours } from '../../../src/core/behavior/throttle.ts';
import type { DevSignal } from '../../../src/core/dev/signals.ts';
import type { CoreEvent, CoreState, Effect } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';
import { effectsOf, shownAnims } from '../../fixtures/engine.ts';
import { runId as id } from '../../fixtures/run-id.ts';

// 22:00–07:00 local.
vi.mock('../../../src/content/behavior.ts', async (original) => {
  const actual = await original<typeof import('../../../src/content/behavior.ts')>();
  return { ...actual, THROTTLE: { ...actual.THROTTLE, quietHours: { fromMin: 22 * 60, toMin: 7 * 60 } } };
});

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk', 'worried', 'startle'];
const HOUR = 3_600_000;
const TZ_MIN = 120;
/** UTC ms of a local hour on day 10 (local = UTC + `TZ_MIN`). */
const localAt = (hour: number): number => 10 * 24 * HOUR + hour * HOUR - TZ_MIN * 60_000;

const calm = (): CoreState =>
  makeCoreState(
    { wakeAt: null },
    { seed: 7, character: makeCharacter(ANIMS), world: makeWorld({ tzOffsetMin: TZ_MIN }), now: localAt(12) },
  );
const dev = (signal: DevSignal): CoreEvent => ({ type: 'dev', signal });
const notices = (effects: readonly Effect[]): unknown[] => effectsOf(effects, 'Notice').map((e) => e.notice);

const EVENTS: readonly CoreEvent[] = [
  dev({ source: 'agent', kind: 'helpers-start', slot: 's' }),
  dev({ source: 'ci', kind: 'red', runId: id(3) }),
  dev({ source: 'handoff', kind: 'taken' }),
  dev({ source: 'mcp', kind: 'say' }),
  dev({ source: 'mcp', kind: 'notify', level: 'error' }),
];

describe('quiet hours', () => {
  it('sanity: the mocked window is in force (22:00–07:00 local), so the drops below are quiet hours, not a no-op', () => {
    expect(THROTTLE.quietHours).toEqual({ fromMin: 22 * 60, toMin: 7 * 60 });
    expect(isQuietHours(localAt(23), TZ_MIN, THROTTLE.quietHours)).toBe(true);
    expect(isQuietHours(localAt(21), TZ_MIN, THROTTLE.quietHours)).toBe(false);
  });

  it('inside the local window: no notice of any kind, the body still reacts, the gap is not stamped', () => {
    for (const event of EVENTS) {
      const result = step(calm(), event, localAt(23));
      expect(notices(result.effects)).toEqual([]);
      expect(shownAnims(result.effects)).toHaveLength(1);
      expect(result.state.throttle.lastLineAt).toBeNull();
    }
  });

  it('the window is read in local time: 21:00 local tells, 06:59 local does not', () => {
    for (const event of EVENTS) {
      expect(notices(step(calm(), event, localAt(21)).effects)).toHaveLength(1);
      expect(notices(step(calm(), event, localAt(7) - 60_000).effects)).toEqual([]);
    }
  });
});
