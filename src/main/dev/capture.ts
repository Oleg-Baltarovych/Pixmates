// Dev-only (unpackaged + `--capture-stage=<dir>`): captures the stage page, crops to the sprite and composites it
// over a light and a dark backdrop, so agents can check the render without screenshotting the user's desktop.
// `--capture-poses` (M1-27) instead pushes a fixed series of `stage:frame-state` snapshots (idle, walk right at two
// moments, walk left, reversed turn, standing and sitting on a raised edge, sleep at six moments, hidden) with a seq
// above main's, so the core's own pushes are dropped as stale, and captures each one: the stage renderer is checked on
// exactly the poses an art review needs. A shot on a raised edge records where the edge falls (device px) next to the
// sprite's rows; `marker` draws it as a 1-device-px line in the composites. M1-29 adds FX marks: petted (heart),
// startle («!»), poke burst (sweat), sweat on a mirrored walk, sleep with its Zzz at several of its frames. D-33: the
// switch cover `poof` over the idle, one shot mid each of its 5 frames. M1-32 adds the vampire's `cloak_hide` startle at six moments (sweep, overshoot, hold,
// peek, lowering, the held last frame); a pack without it shows its fallback (`*` → idle_a).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeImage, screen, type BrowserWindow, type NativeImage } from 'electron';
import { SWITCH_POOF } from '../../content/behavior.ts';
import { COVER_PLAY, WALK_TRAVEL } from '../../content/stage.ts';
import type { FxMark } from '../../core/types.ts';
import type { PayloadOf } from '../../shared/ipc.ts';
import { CHANNEL } from '../../shared/ipc-channels.ts';
import { sendEvent } from '../ipc/handle.ts';

const DELAY_MS = 4000;
const PAD = 24;
export const CAPTURE_BACKDROPS = { light: [236, 240, 244], dark: [27, 31, 42] } as const;
/**
 * The edge marker (`Shot.marker`): a 1-device-px neutral grey "window top" line, readable on both backdrops (M1-33
 * review), drawn behind the sprite like a real window edge (the hanging legs stay on top of it).
 */
const MARKER = [128, 128, 128] as const;

type FrameState = PayloadOf<'stage:frame-state'>;

/** The surface the sprite stands or sits on (overlay DIP), and whether to draw it. */
export interface Edge {
  readonly y: number;
  /** The display's scale factor: the captured bitmap is in device px whatever the image reports. */
  readonly scaleFactor: number;
  readonly marker: boolean;
}

/** One shot composited over both backdrops (BGRA, device px), as written to disk. */
export interface Composite {
  readonly width: number;
  readonly height: number;
  readonly light: Buffer;
  readonly dark: Buffer;
}

/** Writes `<name>-light.png` / `<name>-dark.png` (the sprite crop over each backdrop) and `<name>-capture.json` (geometry,
 * device px; with `edge`: its device row and the sprite's opaque rows above and below it). Returns the two composites
 * (M1-33 contact sheets), or undefined when nothing on the page is opaque. */
export function composeShot(image: NativeImage, dir: string, name: string, edge?: Edge): Composite | undefined {
  const page = image.getSize();
  // The bitmap is in device px (125 % → 1.25× the DIP size): crop and scan in device px, never resample.
  const scaleFactor = image.getScaleFactors()[0] ?? 1;
  const bgra = image.toBitmap({ scaleFactor });
  const height = Math.round(page.height * scaleFactor);
  const w = Math.round(bgra.length / 4 / height);
  let minX = w;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < w; x++) {
      if ((bgra[(y * w + x) * 4 + 3] ?? 0) === 0) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  mkdirSync(dir, { recursive: true });
  // The edge lies between device rows `edgeRow − 1` (last row above it) and `edgeRow` (first row of the surface).
  const edgeDevice = edge === undefined ? undefined : edge.y * edge.scaleFactor;
  const edgeRow = edgeDevice === undefined ? undefined : Math.round(edgeDevice);
  const info = {
    pageDip: page,
    scaleFactor,
    bitmap: { width: w, height },
    sprite: { minX, minY, maxX, maxY },
    ...(edge === undefined || edgeRow === undefined
      ? {}
      : {
          edge: { dip: edge.y, device: edgeDevice, row: edgeRow },
          rowsAbove: Math.max(0, Math.min(maxY + 1, edgeRow) - minY),
          rowsBelow: Math.max(0, maxY + 1 - Math.max(minY, edgeRow)),
        }),
  };
  writeFileSync(join(dir, `${name}-capture.json`), JSON.stringify(info, null, 2));
  if (maxX < 0) return undefined;
  const x0 = Math.max(0, minX - PAD);
  const y0 = Math.max(0, minY - PAD);
  const cw = Math.min(w, maxX + PAD + 1) - x0;
  const ch = Math.min(height, maxY + PAD + 1) - y0;
  const composites: Partial<Record<keyof typeof CAPTURE_BACKDROPS, Buffer>> = {};
  for (const backdrop of ['light', 'dark'] as const) {
    const [r, g, b] = CAPTURE_BACKDROPS[backdrop];
    const out = Buffer.alloc(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const s = ((y + y0) * w + (x + x0)) * 4;
        const d = (y * cw + x) * 4;
        const a = (bgra[s + 3] ?? 0) / 255;
        // Captured pixels are premultiplied BGRA.
        out[d] = Math.round((bgra[s] ?? 0) + b * (1 - a));
        out[d + 1] = Math.round((bgra[s + 1] ?? 0) + g * (1 - a));
        out[d + 2] = Math.round((bgra[s + 2] ?? 0) + r * (1 - a));
        out[d + 3] = 255;
        if (edge?.marker === true && y + y0 === edgeRow && a === 0) {
          [out[d + 2], out[d + 1], out[d]] = MARKER;
        }
      }
    }
    const png = nativeImage.createFromBitmap(out, { width: cw, height: ch }).toPNG();
    writeFileSync(join(dir, `${name}-${backdrop}.png`), png);
    composites[backdrop] = out;
  }
  const { light, dark } = composites;
  return light && dark ? { width: cw, height: ch, light, dark } : undefined;
}

/** What the pose series needs from the stage controller. */
export interface PoseSource {
  /** The pack on stage (frame-state `key`). */
  readonly character: () => string | undefined;
  /** The stage's integer sprite scale (device px per art px). */
  readonly scale: () => number;
}

type Pose = Pick<FrameState, 'anim' | 'facing' | 'playback' | 'motion' | 'visible' | 'rest'>;

/** One shot of the series: the snapshot pushed, captured `atMs` later. */
interface Shot {
  readonly name: string;
  readonly atMs: number;
  /** `y` = the overlay bottom (the floor) unless `raised` (a window top 30 % up: room for legs below the edge). */
  readonly raised?: boolean;
  /** Draw the raised edge as a 1-device-px line (dev review of the seat row). */
  readonly marker?: boolean;
  readonly pose: (x: number, y: number, stepDip: number) => Pose;
  /** FX marks listed with the pose: each lasts `forMs` from the push (null = until the next pose, like the Zzz). */
  readonly fx?: readonly { readonly mark: FxMark; readonly forMs: number | null }[];
}

const FRAME_MS = 1000 / WALK_TRAVEL.fps;
const RAISE = 0.3;
/** Above any seq main reaches in a dev session: main's own snapshots are dropped as stale while the series runs. */
const SEQ_BASE = 1_000_000_000;

const still = (anim: string, x: number, y: number, extra: Partial<Pose> = {}): Pose => ({
  anim,
  facing: 'front',
  playback: 'fwd',
  motion: { kind: 'still', x, y },
  visible: true,
  // The seated shots sit on a raised edge (by the seat); the floor rest is the scenarios' (D-32).
  rest: 'anchor',
  ...extra,
});
const walk = (dir: 'left' | 'right', x: number, y: number, stepDip: number): Pose => ({
  anim: 'walk',
  facing: dir,
  playback: 'fwd',
  motion: { kind: 'walk', x0: x, y, dir, steps: 40, stepDip },
  visible: true,
  rest: 'anchor',
});

const ZZZ = [{ mark: 'zzz', forMs: null }] as const;

const SHOTS: readonly Shot[] = [
  { name: 'idle', atMs: 500, pose: (x, y) => still('idle_a', x, y) },
  // Two moments of one walk: the second is 8 strides (8 frames) further along.
  { name: 'walk-right-a', atMs: 2.5 * FRAME_MS, pose: (x, y, step) => walk('right', x, y, step) },
  { name: 'walk-right-b', atMs: 10.5 * FRAME_MS, pose: (x, y, step) => walk('right', x, y, step) },
  { name: 'walk-left', atMs: 2.5 * FRAME_MS, pose: (x, y, step) => walk('left', x, y, step) },
  // Reversed one-shot after a left walk: ends on frame 0, front-ish, no mirror jump.
  { name: 'turn-rev', atMs: 600, pose: (x, y) => still('turn', x, y, { facing: 'left', playback: 'rev' }) },
  // Standing on a raised edge: the lowest opaque row must be the last one above it (nothing cut, nothing floating).
  { name: 'idle-raised', atMs: 500, raised: true, pose: (x, y) => still('idle_a', x, y) },
  { name: 'sit', atMs: 500, raised: true, marker: true, pose: (x, y) => still('sit_edge', x, y) },
  // Sleep with its Zzz (M1-29), which plays its own 3 fps strip of 6 frames: one shot in the middle of each Zzz frame
  // (167 + 333·k ms), i.e. over sleep frames 0 / 1 / 1 / 2 / 3 / 3 at the 2 fps cap.
  ...[0, 1, 2, 3, 4, 5].map((k): Shot => ({
    name: `sleep-zzz${String(k)}`,
    atMs: Math.round(((k + 0.5) * 1_000) / 3),
    raised: true,
    pose: (x, y) => still('sleep', x, y),
    fx: ZZZ,
  })),
  // FX marks (M1-29) as the core emits them with their reactions.
  { name: 'petted-a', atMs: 200, pose: (x, y) => still('petted', x, y), fx: [{ mark: 'heart', forMs: 2_000 }] },
  { name: 'petted-b', atMs: 450, pose: (x, y) => still('petted', x, y), fx: [{ mark: 'heart', forMs: 2_000 }] },
  { name: 'startle', atMs: 450, pose: (x, y) => still('startle', x, y), fx: [{ mark: 'exclaim', forMs: 1_000 }] },
  // The vampire's startle (M1-32, 9 frames @ 10 fps, once, «!» for the startle hold): one shot mid-frame 1, 3, 4, 5, 7
  // and after the end (the last frame held).
  ...[1, 3, 4, 5, 7, 10].map((f): Shot => ({
    name: `cloak-hide-f${String(Math.min(f, 8))}`,
    atMs: f * 100 + 50,
    pose: (x, y) => still('cloak_hide', x, y),
    fx: [{ mark: 'exclaim', forMs: 1_000 }],
  })),
  { name: 'poke-burst', atMs: 300, pose: (x, y) => still('worried', x, y), fx: [{ mark: 'sweat', forMs: 2_000 }] },
  // Mirrored frame: the sweat drop follows the mirrored anchor and its side offset flips with it.
  {
    name: 'walk-left-sweat',
    atMs: 2.5 * FRAME_MS,
    pose: (x, y, step) => walk('left', x, y, step),
    fx: [{ mark: 'sweat', forMs: 2_000 }],
  },
  // The switch cover (D-33, 5 frames at 12 fps): one shot mid each frame; frames 1–2 must hide the whole body.
  ...Array.from({ length: COVER_PLAY.frames }, (_, k): Shot => ({
    name: `poof-f${String(k)}`,
    atMs: Math.round(((k + 0.5) * 1_000) / COVER_PLAY.fps),
    pose: (x, y) => still('idle_a', x, y),
    fx: [{ mark: SWITCH_POOF.fx, forMs: SWITCH_POOF.coverMs }],
  })),
  { name: 'hidden', atMs: 300, pose: (x, y) => still('idle_a', x, y, { visible: false }) },
];

function capturePoses(stage: () => BrowserWindow | undefined, dir: string, source: PoseSource): void {
  const push = (win: BrowserWindow, character: string, seq: number, pose: Pose, fx: Shot['fx'] = []): void => {
    const now = Date.now();
    const marks = fx.map(({ mark, forMs }) => ({ mark, untilMs: forMs === null ? null : now + forMs }));
    const frame: FrameState = { seq, key: character, sinceMs: now, fx: marks, ...pose };
    sendEvent((role) => (role === 'stage' ? win.webContents : undefined), 'stage', CHANNEL.stageFrameState, frame);
  };
  const run = async (): Promise<void> => {
    for (const [index, shot] of SHOTS.entries()) {
      const win = stage();
      const character = source.character();
      if (!win || character === undefined) return;
      const bounds = win.getContentBounds();
      const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor;
      const stepDip = (WALK_TRAVEL.pxPerFrame * source.scale()) / scaleFactor;
      const y = shot.raised === true ? Math.round(bounds.height * (1 - RAISE)) : bounds.height;
      const pose = shot.pose(Math.round(bounds.width / 2), y, stepDip);
      // The stage keeps a mark's clock while it stays listed (a re-shown sleeper's Zzz does not restart): first drop
      // the marks, so every shot's marks start at its own push and `atMs` picks their frame.
      push(win, character, SEQ_BASE + 2 * index, pose);
      push(win, character, SEQ_BASE + 2 * index + 1, pose, shot.fx);
      await new Promise((resolve) => setTimeout(resolve, shot.atMs));
      const edge = shot.raised === true ? { y, scaleFactor, marker: shot.marker === true } : undefined;
      composeShot(await win.webContents.capturePage(), dir, `stage-${shot.name}`, edge);
    }
    // The stage now drops the core's own snapshots (their seq is lower) until a restart: leave it showing a standing
    // idle on the floor rather than the last (hidden) shot.
    const win = stage();
    const character = source.character();
    if (win && character !== undefined) {
      const bounds = win.getContentBounds();
      push(win, character, SEQ_BASE + 2 * SHOTS.length, still('idle_a', Math.round(bounds.width / 2), bounds.height));
    }
    console.log(`[dev] stage poses captured to ${dir}; restart the app to hand the stage back to the core`);
  };
  setTimeout(() => {
    void run();
  }, DELAY_MS);
}

/** One capture after the stage settles, or (`poses`) the M1-27 pose series. */
export function captureStageForDev(stage: () => BrowserWindow | undefined, dir: string, poses?: PoseSource): void {
  if (poses) {
    capturePoses(stage, dir, poses);
    return;
  }
  setTimeout(() => {
    const win = stage();
    if (!win) return;
    void win.webContents.capturePage().then((image) => {
      composeShot(image, dir, 'stage');
      console.log(`[dev] stage captured to ${dir}`);
    });
  }, DELAY_MS);
}

/** `--dev-switches=<n>` bounds: at least one switch, at most two rounds of the eight built-ins. */
export const DEV_SWITCHES = { min: 1, max: 16 } as const;

/** The `--dev-switches` count, or undefined when absent or outside `DEV_SWITCHES` (warned). */
export function devSwitchCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const count = Number(raw);
  if (Number.isInteger(count) && count >= DEV_SWITCHES.min && count <= DEV_SWITCHES.max) return count;
  console.warn(
    `[dev] --dev-switches wants a whole number ${String(DEV_SWITCHES.min)}..${String(DEV_SWITCHES.max)}: one shot instead`,
  );
  return undefined;
}

/** After each switch request (ms): the load, the leave (poof smoke or walk-off), the commit and the arrival. */
const SWITCH_SHOTS_MS = [150, 450, 1_200, 2_400, 4_000] as const;
/** Between requests: a whole switch (≤ 3 s per half, D-29) plus the load and some idle. */
const SWITCH_EVERY_MS = 10_000;

/**
 * Dev `--dev-switches=<n>` (M1-30): requests `n` switches through the same path as the tray's «Наступний персонаж»
 * and captures the stage at fixed moments after each one (`switch-<i>-<ms>`); the stage renderer logs its open
 * character atlases after every swap (dev), so a leak shows as a count above 1 that grows across the run.
 */
export function captureSwitchesForDev(
  stage: () => BrowserWindow | undefined,
  dir: string,
  next: () => void,
  count: number,
): void {
  const run = async (): Promise<void> => {
    for (let i = 1; i <= count; i++) {
      next();
      let waited = 0;
      for (const at of SWITCH_SHOTS_MS) {
        await new Promise((resolve) => setTimeout(resolve, at - waited));
        waited = at;
        const win = stage();
        if (!win) return;
        composeShot(await win.webContents.capturePage(), dir, `switch-${String(i)}-${String(at)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, SWITCH_EVERY_MS - waited));
    }
    console.log(`[dev] ${String(count)} switches captured to ${dir}`);
  };
  setTimeout(() => {
    run().catch((error: unknown) => {
      console.error(`[dev] switch capture failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    });
  }, DELAY_MS);
}
