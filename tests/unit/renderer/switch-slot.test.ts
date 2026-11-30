// M1-30: the stage's switch slot. Main names the switch target as the `incoming` entry of `stage:characters`; the stage
// builds it without drawing it, reports `stage:loaded` once for it, frees a target that is superseded or dropped, and
// hands the built actor over when main commits (the target comes back as the `active` entry). The stage decides
// nothing: every transition follows a payload from main or the end of a build.
import { describe, expect, it } from 'vitest';
import {
  buildSignature,
  initialSlot,
  stepSlot,
  SwitchSlot,
  type Slot,
  type SlotEffect,
  type SlotEvent,
  type SlotTarget,
} from '../../../src/renderer/stage/switch-slot.ts';

interface FakeActor {
  readonly name: string;
}

const target = (key: string): SlotTarget => ({
  key,
  signature: buildSignature({ key, atlasUrl: `app://characters/${key}/atlas.png` }),
});
const payload = (incoming: string | undefined, active: readonly string[]): SlotEvent<FakeActor> => ({
  type: 'payload',
  incoming: incoming === undefined ? undefined : target(incoming),
  active: active.map((key) => target(key).signature),
});

/** Runs `events` from the initial slot; returns the last slot and every effect in order. */
function run(events: readonly SlotEvent<FakeActor>[]): { slot: Slot<FakeActor>; effects: SlotEffect<FakeActor>[] } {
  let slot = initialSlot<FakeActor>();
  const effects: SlotEffect<FakeActor>[] = [];
  for (const event of events) {
    const step = stepSlot(slot, event);
    slot = step.slot;
    effects.push(...step.effects);
  }
  return { slot, effects };
}

describe('stepSlot', () => {
  it('builds the incoming target once, however often main re-pushes it', () => {
    const { slot, effects } = run([payload('witch', ['maid']), payload('witch', ['maid'])]);
    expect(effects).toEqual([{ kind: 'build', target: target('witch'), token: 1 }]);
    expect(slot.state).toEqual({ kind: 'loading', target: target('witch'), token: 1 });
  });

  // Review M1-30: main may abort and re-request the same pack before the stage applied the drop; `apply()` coalesces
  // both pushes into one unchanged payload, and main (which reset its accepted target) waits for a fresh report. So
  // the slot re-sends its result on every push of its target; main de-duplicates (a size nudge re-pushes it too).
  it('reports a finished build, keeps it ready without drawing it, and re-reports on every push of it', () => {
    const actor = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor },
      payload('witch', ['maid']), // abort + re-request coalesced (or a size nudge): the same build, a fresh report
    ]);
    expect(effects).toEqual([
      { kind: 'build', target: target('witch'), token: 1 },
      { kind: 'report', key: 'witch', ok: true },
      { kind: 'report', key: 'witch', ok: true },
    ]);
    expect(slot.state).toEqual({ kind: 'ready', target: target('witch'), actor });
  });

  it('reports a failed build and remembers the failed target', () => {
    const { slot, effects } = run([payload('witch', ['maid']), { type: 'failed', token: 1 }]);
    expect(effects.slice(1)).toEqual([{ kind: 'report', key: 'witch', ok: false }]);
    expect(slot.state).toEqual({ kind: 'failed', target: target('witch') });
  });

  it('re-reports a failed target on a re-push without rebuilding it, until it changes or goes away', () => {
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'failed', token: 1 },
      payload('witch', ['maid']),
      payload('witch', ['maid']),
    ]);
    expect(effects).toEqual([
      { kind: 'build', target: target('witch'), token: 1 },
      { kind: 'report', key: 'witch', ok: false },
      { kind: 'report', key: 'witch', ok: false },
      { kind: 'report', key: 'witch', ok: false },
    ]);
    expect(slot.state).toEqual({ kind: 'failed', target: target('witch') });
    // Dropped, then asked for again: a fresh build.
    const again = run([
      payload('witch', ['maid']),
      { type: 'failed', token: 1 },
      payload(undefined, ['maid']),
      payload('witch', ['maid']),
    ]);
    expect(again.effects.slice(2)).toEqual([{ kind: 'build', target: target('witch'), token: 2 }]);
    // Another target replaces the failed one.
    const other = run([payload('witch', ['maid']), { type: 'failed', token: 1 }, payload('ronin', ['maid'])]);
    expect(other.effects.slice(2)).toEqual([{ kind: 'build', target: target('ronin'), token: 2 }]);
  });

  it('adopts the committed target and builds the next incoming from the same payload', () => {
    const witch = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor: witch },
      payload('ronin', ['witch']),
    ]);
    expect(effects.slice(2)).toEqual([
      { kind: 'adopt', actor: witch },
      { kind: 'build', target: target('ronin'), token: 2 },
    ]);
    expect(slot.state).toEqual({ kind: 'loading', target: target('ronin'), token: 2 });
  });

  it('drops a build still loading when its target comes back as active, and frees it when it lands', () => {
    const late = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      payload(undefined, ['witch']), // never adopts an unbuilt target: the active build path draws it
      { type: 'built', token: 1, actor: late },
    ]);
    expect(effects.slice(1)).toEqual([{ kind: 'destroy', actor: late }]);
    expect(slot.state).toEqual({ kind: 'idle' });
  });

  it('hands the ready actor over when main commits it (the target comes back as active)', () => {
    const actor = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor },
      payload(undefined, ['witch']),
    ]);
    expect(effects.at(-1)).toEqual({ kind: 'adopt', actor });
    expect(effects.filter((e) => e.kind === 'destroy')).toEqual([]);
    expect(slot.state).toEqual({ kind: 'idle' });
  });

  it('frees a ready target main dropped (abort: timeout, refused) without adopting it', () => {
    const actor = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor },
      payload(undefined, ['maid']),
    ]);
    expect(effects.at(-1)).toEqual({ kind: 'destroy', actor });
    expect(slot.state).toEqual({ kind: 'idle' });
  });

  it('frees a superseded ready target and builds the new one', () => {
    const witch = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor: witch },
      payload('ronin', ['maid']),
    ]);
    expect(effects.slice(-2)).toEqual([
      { kind: 'destroy', actor: witch },
      { kind: 'build', target: target('ronin'), token: 2 },
    ]);
    expect(slot.state).toEqual({ kind: 'loading', target: target('ronin'), token: 2 });
  });

  it('frees a build that lands after its target was superseded, and never reports it', () => {
    const late = { name: 'witch' };
    const ronin = { name: 'ronin' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      payload('ronin', ['maid']),
      { type: 'built', token: 1, actor: late },
      { type: 'failed', token: 1 }, // a stale failure is just as silent
      { type: 'built', token: 2, actor: ronin },
    ]);
    expect(effects).toEqual([
      { kind: 'build', target: target('witch'), token: 1 },
      { kind: 'build', target: target('ronin'), token: 2 },
      { kind: 'destroy', actor: late },
      { kind: 'report', key: 'ronin', ok: true },
    ]);
    expect(slot.state).toEqual({ kind: 'ready', target: target('ronin'), actor: ronin });
  });

  it('frees a build that lands after main dropped its target', () => {
    const late = { name: 'witch' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      payload(undefined, ['maid']),
      { type: 'built', token: 1, actor: late },
    ]);
    expect(effects.slice(1)).toEqual([{ kind: 'destroy', actor: late }]);
    expect(slot.state).toEqual({ kind: 'idle' });
  });

  it('rebuilds a target whose atlas changed under the same key', () => {
    const actor = { name: 'witch' };
    const moved: SlotTarget = { key: 'witch', signature: 'witch|app://characters/witch/atlas-2.png' };
    const { effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor },
      { type: 'payload', incoming: moved, active: [target('maid').signature] },
    ]);
    expect(effects.slice(-2)).toEqual([
      { kind: 'destroy', actor },
      { kind: 'build', target: moved, token: 2 },
    ]);
  });

  it('frees the ready target on teardown and every build that lands after it', () => {
    const ready = { name: 'witch' };
    const late = { name: 'ronin' };
    const { slot, effects } = run([
      payload('witch', ['maid']),
      { type: 'built', token: 1, actor: ready },
      { type: 'teardown' },
      payload('ronin', ['maid']),
      { type: 'teardown' },
      { type: 'built', token: 2, actor: late },
    ]);
    expect(effects.filter((e) => e.kind === 'destroy')).toEqual([
      { kind: 'destroy', actor: ready },
      { kind: 'destroy', actor: late },
    ]);
    expect(effects.filter((e) => e.kind === 'report')).toEqual([{ kind: 'report', key: 'witch', ok: true }]);
    expect(slot.state).toEqual({ kind: 'idle' });
  });
});

describe('SwitchSlot', () => {
  /** A slot whose builds the test settles by hand; counts live actors (built and not destroyed or adopted). */
  function harness() {
    const pending = new Map<string, { resolve: (a: FakeActor) => void; reject: (e: Error) => void }>();
    const live = new Set<FakeActor>();
    const reports: [string, boolean][] = [];
    const failures: string[] = [];
    const slot = new SwitchSlot<FakeActor>({
      build: (t) =>
        new Promise<FakeActor>((resolve, reject) => {
          pending.set(t.key, {
            resolve: (actor) => {
              live.add(actor);
              resolve(actor);
            },
            reject,
          });
        }),
      destroy: (actor) => {
        expect(live.delete(actor)).toBe(true); // never freed twice, never a stranger
      },
      report: (key, ok) => reports.push([key, ok]),
      failed: (key) => failures.push(key),
    });
    const settle = async (key: string, ok = true): Promise<FakeActor | undefined> => {
      const p = pending.get(key);
      pending.delete(key);
      const actor = { name: key };
      if (ok) p?.resolve(actor);
      else p?.reject(new Error('atlas: HTTP 404'));
      await Promise.resolve();
      await Promise.resolve();
      return ok ? actor : undefined;
    };
    return { slot, live, reports, failures, settle };
  }

  it('reports the built target and returns it to adopt on commit', async () => {
    const h = harness();
    expect(h.slot.payload(target('witch'), [target('maid').signature])).toBeUndefined();
    const witch = await h.settle('witch');
    expect(h.reports).toEqual([['witch', true]]);
    const adopted = h.slot.payload(undefined, [target('witch').signature]);
    expect(adopted).toBe(witch);
  });

  it('reports a failed build as not loaded, with the reason for the log', async () => {
    const h = harness();
    h.slot.payload(target('witch'), [target('maid').signature]);
    await h.settle('witch', false);
    expect(h.reports).toEqual([['witch', false]]);
    expect(h.failures).toEqual(['witch']);
  });

  it('re-sends its result when an abort + re-request reaches it as one unchanged payload', async () => {
    const h = harness();
    h.slot.payload(target('witch'), [target('maid').signature]);
    await h.settle('witch');
    h.slot.payload(target('witch'), [target('maid').signature]);
    expect(h.reports).toEqual([
      ['witch', true],
      ['witch', true],
    ]);
    expect(h.live.size).toBe(1); // still the one build
  });

  it('re-reports a failed target on a re-push without building it again', async () => {
    const h = harness();
    h.slot.payload(target('witch'), [target('maid').signature]);
    await h.settle('witch', false);
    h.slot.payload(target('witch'), [target('maid').signature]);
    expect(h.reports).toEqual([
      ['witch', false],
      ['witch', false],
    ]);
    expect(h.failures).toEqual(['witch']); // one build, one failure
  });

  it('frees a build that lands after teardown', async () => {
    const h = harness();
    h.slot.payload(target('witch'), [target('maid').signature]);
    h.slot.teardown();
    await h.settle('witch');
    expect(h.live.size).toBe(0);
    expect(h.reports).toEqual([]);
  });
});
