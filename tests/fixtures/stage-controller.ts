// StageController test harness (plan M1-22): stub packs, a fake stage window that records what main sends, and a
// controller wired to them with the IPC handlers it registers (payloads parsed by the real contracts first).
import type { BrowserWindow } from 'electron';
import { vi } from 'vitest';
import { shownAt } from '../../src/core/behavior/engine.ts';
import type { CharacterPack } from '../../src/main/characters/registry.ts';
import { StageController, type MoodPort, type StageControllerDeps } from '../../src/main/stage/controller.ts';
import type { MoodState } from '../../src/core/types.ts';
import { IPC, type PayloadOf } from '../../src/shared/ipc.ts';
import type { Manifest } from '../../src/shared/pack.ts';

export type FrameState = PayloadOf<'stage:frame-state'>;
export type Characters = PayloadOf<'stage:characters'>;

export const ALL_ANIMS = [
  'idle_a',
  'idle_b',
  'walk',
  'turn',
  'happy',
  'wave',
  'think',
  'talk',
  'sit_edge',
  'drag',
  'fall',
];

/** A manifest the `stage:characters` contract accepts: one 48 × 56 frame per animation. */
export function stubPack(
  id: string,
  anims: readonly string[] = ALL_ANIMS,
  fallbacks: Record<string, string> = {},
  /** Per-animation pivots (e.g. the seated `sleep` / `sit_edge` seat, 0…1 of the frame). */
  anchors: Record<string, { x: number; y: number }> = {},
) {
  const animations = Object.fromEntries(
    anims.map((name, i) => [
      name,
      {
        file: 'sprites/atlas.png',
        frames: 1,
        fps: 6,
        loop: true,
        origin: { x: i * 48, y: 0 },
        ...(anchors[name] ? { anchor: anchors[name] } : {}),
      },
    ]),
  );
  const manifest = {
    id,
    frameSize: { w: 48, h: 56 },
    anchor: { x: 0.5, y: 1 },
    scaleRef: 48,
    animations,
    fallbacks,
  } as unknown as Manifest; // test stub: the controller reads sizing, animations, fallbacks and anchor only
  return { id, dir: '', manifest, atlas: 'sprites/atlas.png', atlasSize: { width: 48, height: 56 } } as CharacterPack;
}

/** A stage window that records what main sends (in one ordered log), the click-through it sets and its listeners. */
export function fakeWindow() {
  const loadHandlers: (() => void)[] = [];
  const windowHandlers = new Map<string, (() => void)[]>();
  const send = vi.fn<(channel: string, payload: unknown) => void>();
  const setIgnoreMouseEvents = vi.fn<(ignore: boolean) => void>();
  const win = {
    setIgnoreMouseEvents,
    setAlwaysOnTop: vi.fn(),
    setBounds: vi.fn(),
    on: (event: string, handler: () => void) => {
      windowHandlers.set(event, [...(windowHandlers.get(event) ?? []), handler]);
    },
    webContents: {
      on: (event: string, handler: () => void) => {
        if (event === 'did-finish-load') loadHandlers.push(handler);
      },
      send,
      isDestroyed: () => false,
    },
  } as unknown as BrowserWindow; // test stub: the controller touches only these members
  const sent = (channel: string): unknown[] => send.mock.calls.filter(([c]) => c === channel).map(([, p]) => p);
  return {
    win,
    /** Every push in order, as `[channel, payload]`. */
    log: () => send.mock.calls,
    frames: () => sent('stage:frame-state') as FrameState[],
    characters: () => sent('stage:characters') as Characters[],
    lastFrame: () => (sent('stage:frame-state') as FrameState[]).at(-1),
    ignore: () => setIgnoreMouseEvents.mock.calls.at(-1)?.[0],
    /** How many times main set click-through. */
    ignoreCount: () => setIgnoreMouseEvents.mock.calls.length,
    reload: () => {
      for (const handler of loadHandlers) handler();
    },
    /** Raises a BrowserWindow event (e.g. `session-end`). */
    emit: (event: string) => {
      for (const handler of windowHandlers.get(event) ?? []) handler();
    },
  };
}

/** How far above the foot pivot the default cursor sits: inside the frame at any scale (48 × 56 art px, scale ≥ 1). */
export const CURSOR_ON_BODY_DIP = 10;

type Handler = (request: unknown, role: 'stage') => void;

export function rig(
  overrides: Partial<StageControllerDeps> = {},
  packs: CharacterPack[] = [stubPack('pixmates.maid')],
) {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1032 }, scaleFactor: 1.25 };
  const window = fakeWindow();
  const late: { stage?: StageController } = {};
  const stage = new StageController({
    stage: () => window.win,
    display: () => display,
    // By default the cursor is on the character (screen DIP), as for a real right-click on it: `CURSOR_ON_BODY_DIP`
    // above the foot pivot where the stage shows it now.
    cursor: () => {
      const core = late.stage?.core;
      if (!core) return { x: 0, y: 0 };
      const at = shownAt(core, Date.now());
      return { x: display.workArea.x + at.x, y: display.workArea.y + at.y - CURSOR_ON_BODY_DIP };
    },
    now: () => Date.now(),
    seed: 7,
    characters: () => packs.map((pack) => ({ key: pack.id, pack })),
    ...overrides,
  });
  late.stage = stage;
  const handlers = new Map<string, Handler>();
  // test stub: register only calls `on(channel, handler)` on the router
  stage.register({ on: (channel: string, handler: Handler) => handlers.set(channel, handler) } as unknown as Parameters<
    StageController['register']
  >[0]);
  // The router parses with the contract before a handler runs; so does this stand-in.
  const send = (channel: 'stage:input' | 'stage:hit' | 'stage:loaded', payload: unknown): void => {
    handlers.get(channel)?.(IPC[channel].request.parse(payload), 'stage');
  };
  return { stage, display, window, send };
}

/** Advances the fake clock in `step` ms slices (timers fire on the way). */
export const run = (ms: number, step = 1_000): void => {
  vi.advanceTimersByTime(0);
  for (let t = 0; t < ms; t += step) vi.advanceTimersByTime(Math.min(step, ms - t));
};

/** An in-memory `MoodPort` that records the calls in order. */
export function memoryMoods(stored: Record<string, MoodState> = {}) {
  const calls: string[] = [];
  const moods: MoodPort = {
    load: (id) => stored[id],
    persist: (id, mood) => {
      calls.push(`persist ${id}`);
      stored[id] = mood;
    },
    flush: () => calls.push('flush'),
  };
  return { moods, calls, stored };
}
