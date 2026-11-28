// Engine replay and fuzz (plan M1-14, acceptance 1): a seeded 1 h script replays byte-identically, and long seeded
// random event streams (windows appearing, moving and closing, work-area and scale changes, pointer gestures, drags
// and flings, menus, idle/power/visibility reports, switches with good, failed and late loads, fractional times, the
// clock stepping back) never break the engine's invariants after any step.
import { describe, expect, it } from 'vitest';
import { USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { nextFloat } from '../../../src/core/rng.ts';
import type {
  Behavior,
  CoreEvent,
  DesktopWindow,
  MoodState,
  PowerState,
  RngState,
  World,
} from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';
import { drive, input, shows, type Entry, type Script } from '../../fixtures/engine.ts';

/** A tiny seeded generator for the test's own draws (the core's RNG, kept apart from the state's). */
class Draw {
  #rng: RngState;
  constructor(seed: number) {
    this.#rng = seed >>> 0;
  }
  float(): number {
    const next = nextFloat(this.#rng);
    this.#rng = next.state;
    return next.value;
  }
  range(min: number, max: number): number {
    return min + this.float() * (max - min);
  }
  int(min: number, maxInclusive: number): number {
    return Math.floor(this.range(min, maxInclusive + 1));
  }
  chance(p: number): boolean {
    return this.float() < p;
  }
  pick<T>(items: readonly T[]): T {
    const item = items[this.int(0, items.length - 1)];
    if (item === undefined) throw new Error('empty pick');
    return item;
  }
}

const IDS = ['pixmates.goth', 'pixmates.witch', 'pixmates.maid'] as const;
const ANIMS = makeCharacter().anims;
const MOOD: MoodState = { mood: 60, affinity: 5, updatedAt: 0 };

function randomWorld(draw: Draw, previous: World): World {
  const workArea = draw.chance(0.1)
    ? { width: draw.pick([1280, 1536, 1920, 2560]), height: draw.pick([680, 824, 1032, 1392]) }
    : previous.workArea;
  const windows: DesktopWindow[] = Array.from({ length: draw.int(0, 5) }, (_, i) => ({
    id: `w${String(draw.int(0, 7))}-${String(i)}`,
    rect: {
      x: draw.range(-200, workArea.width),
      y: draw.range(-100, workArea.height),
      width: draw.range(1, 1_400),
      height: draw.range(1, 900),
    },
  }));
  return {
    ...previous,
    workArea,
    windows,
    scale: draw.chance(0.05) ? draw.int(2, 5) : previous.scale,
    scaleFactor: draw.chance(0.05) ? draw.pick([1, 1.25, 1.5]) : previous.scaleFactor,
    layer: draw.chance(0.03) ? draw.pick(['on-top', 'desktop'] as const) : previous.layer,
  };
}

/** A random but plausible event stream; `requested` tracks the last switch target so loads answer it (or not). */
function randomScript(seed: number, events: number): Script {
  const draw = new Draw(seed);
  let now = 1_000;
  let world = makeWorld();
  let requested: string | null = null;
  const script: [number, CoreEvent][] = [];
  for (let i = 0; i < events; i += 1) {
    now = draw.chance(0.01) ? now - draw.range(0, 60_000) : now + draw.range(0, 3_000);
    const roll = draw.float();
    let event: CoreEvent;
    if (roll < 0.12) {
      world = randomWorld(draw, world);
      event = { type: 'world', world };
    } else if (roll < 0.35) {
      event = input({
        kind: 'pointer',
        x: draw.range(0, world.workArea.width),
        y: draw.range(0, world.workArea.height),
      });
    } else if (roll < 0.4) {
      event = input({ kind: 'pointer-leave' });
    } else if (roll < 0.47) {
      event = input({ kind: 'hover', overOpaque: draw.chance(0.5) });
    } else if (roll < 0.55) {
      event = input({ kind: 'click' });
    } else if (roll < 0.6) {
      event = input({ kind: 'drag-start' });
    } else if (roll < 0.65) {
      event = input({
        kind: 'drag-end',
        x: draw.range(-50, world.workArea.width + 50),
        y: draw.range(-50, world.workArea.height + 50),
        vx: draw.range(-20_000, 20_000),
        vy: draw.range(-20_000, 20_000),
      });
    } else if (roll < 0.68) {
      event = input({ kind: 'context-menu', x: draw.range(0, 500), y: draw.range(0, 500) });
    } else if (roll < 0.71) {
      event = { type: 'menu-closed' };
    } else if (roll < 0.78) {
      event = { type: 'user-idle', idleMs: draw.chance(0.5) ? 0 : draw.range(0, 2 * USER_IDLE_SLEEP_MS) };
    } else if (roll < 0.82) {
      event = { type: 'power', state: draw.pick<PowerState>(['lock', 'unlock', 'suspend', 'resume']) };
    } else if (roll < 0.85) {
      event = { type: 'visibility', shown: draw.chance(0.6) };
    } else if (roll < 0.9) {
      requested = draw.pick(IDS);
      event = { type: 'switch', to: requested, mood: MOOD };
    } else if (roll < 0.95 && requested !== null) {
      event = draw.chance(0.85)
        ? { type: 'character-loaded', id: requested, ok: true, anims: draw.chance(0.8) ? ANIMS : ['idle_a'] }
        : { type: 'character-loaded', id: requested, ok: false };
    } else {
      event = { type: 'tick' };
    }
    script.push([now, event]);
  }
  return script;
}

const TIMED: ReadonlySet<Behavior['kind']> = new Set([
  'turn',
  'walk',
  'react',
  'fall',
  'land',
  'switch_out',
  'switch_in',
]);
const RESTING: ReadonlySet<Behavior['kind']> = new Set(['idle', 'sit_edge', 'activity']);
const EPS = 1e-6;

/** Every invariant after one step; returns the first broken one (with context) or null. */
function broken({ now, event, result }: Entry): string | null {
  const { state, effects, wakeAt } = result;
  const { behavior, pos, world } = state;
  const at = `${behavior.kind} after ${event.type}${event.type === 'input' ? `:${event.input.kind}` : ''} at ${String(now)}`;
  if (wakeAt !== null && !(wakeAt > now)) return `wakeAt ${String(wakeAt)} not ahead: ${at}`;
  if ((TIMED.has(behavior.kind) || RESTING.has(behavior.kind)) && wakeAt === null) return `no deadline: ${at}`;
  if (TIMED.has(behavior.kind) && behavior.until !== null && behavior.until < behavior.since)
    return `until < since: ${at}`;
  if (![pos.x, pos.y, behavior.since].every(Number.isFinite)) return `non-finite: ${at}`;
  const { width, height } = world.workArea;
  if (pos.x < -EPS || pos.x > width + EPS || pos.y < -EPS || pos.y > height + EPS) {
    return `pos (${String(pos.x)}, ${String(pos.y)}) outside ${String(width)}×${String(height)}: ${at}`;
  }
  if (behavior.kind === 'walk' && (behavior.x1 < -EPS || behavior.x1 > width + EPS)) return `walk x1 outside: ${at}`;
  if (pos.surface.kind === 'floor' && Math.abs(pos.y - height) > EPS) return `floor y ${String(pos.y)}: ${at}`;
  const { surface } = pos;
  if (surface.kind === 'window_top' && !world.windows.some((w) => w.id === surface.id)) {
    return `stale window top ${surface.id}: ${at}`;
  }
  if (world.layer === 'desktop' && surface.kind !== 'floor' && behavior.kind !== 'hidden' && behavior.kind !== 'drag') {
    return `window top on the desktop layer: ${at}`;
  }
  const shown = shows(effects);
  if (shown.length > 1) return `${String(shown.length)} Shows: ${at}`;
  if (effects.some((effect) => effect.type === 'Rejected')) return `rejected: ${at}`;
  for (const { motion } of shown) {
    const numbers =
      motion.kind === 'path'
        ? motion.segments.flatMap((s) => [s.x0, s.y0, s.vx, s.vy, s.durationMs, s.gravity])
        : motion.kind === 'walk'
          ? [motion.x0, motion.y, motion.steps, motion.stepDip]
          : [motion.x, motion.y];
    if (!numbers.every(Number.isFinite)) return `non-finite motion: ${at}`;
  }
  return null;
}

describe('replay determinism', () => {
  it('a seeded 1 h script replays to a byte-identical effect log', () => {
    const script = randomScript(2026, 2_400).filter(([, event]) => event.type !== 'tick');
    // Spread over one hour with the clock always moving forward.
    const hour: Script = script.map(([, event], i) => [1_000 + (i * 3_600_000) / script.length, event]);
    const a = drive(makeCoreState({}, { seed: 11 }), hour, 3_601_000);
    const b = drive(makeCoreState({}, { seed: 11 }), hour, 3_601_000);
    expect(a.log.length).toBeGreaterThan(hour.length);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(b.log));
  });
});

describe('fuzz: invariants after every step', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: 5 000 random events', (seed) => {
    const failures: string[] = [];
    const kinds = new Set<string>();
    const run = drive(makeCoreState({}, { seed }), randomScript(seed, 5_000), undefined, (entry) => {
      kinds.add(entry.result.state.behavior.kind);
      const problem = broken(entry);
      if (problem !== null && failures.length < 5) failures.push(problem);
    });
    expect(failures).toEqual([]);
    expect(run.log.length).toBeGreaterThan(5_000);
    // The stream reaches most states, so the invariants were checked against them.
    expect(kinds.size).toBeGreaterThanOrEqual(10);
  });
});
