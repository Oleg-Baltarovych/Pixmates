// Dev-only (unpackaged + `--capture-scenario=<walk|sit|fling|sleep|switch|chat>` + `--capture-stage=<dir>`, plan M1-33,
// `chat` M2-30):
// runs one behaviour scenario on the real core for every switchable character in roster order and captures the stage
// window at chosen moments, over a light and a dark backdrop (`composeShot`, never the desktop), into
// `<dir>/<scenario>/<id>/`, with a contact sheet, a markdown index and `timings.json` (the core's behaviour timeline per
// character, the switch half durations for D-29, and the behaviour check). Then the app quits.
//
// Each run starts from a fixed state (`scenarioStart`: `initialState` with `SCENARIO_SEED` at a fixed spot) and then
// moves through core functions and core events only (`StageController.runCore`): a stroll picked by the core from the
// stroll entry of the character's own catalogue; a sit picked from its sit entry on a fake window top; a scripted
// drag-start and drag-end with a fixed fling; a `user-idle` report past the sleep threshold, then a click; real switch
// requests; for `chat`, one mock turn (`CHAT_TURN`) sent as the chat controller and turn runner send it (open, thinking,
// talking with the emotion, done with the action, close: no worker, no model, no key). Nothing moves the OS cursor or synthesizes OS input. While a scenario runs, main mutes the real desktop and
// user-idle reports (index.ts), so the fake window (`SCENARIO_WINDOW_ID`, overlay DIP, never a real HWND) and the idle
// override hold; power events still reach the core.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeImage, type BrowserWindow } from 'electron';
import { SHARED_ACTIVITIES } from '../../content/activities.ts';
import { SWITCH_POOF, USER_IDLE_SLEEP_MS } from '../../content/behavior.ts';
import { COVER_PLAY } from '../../content/stage.ts';
import { ACTIVITY_CATALOGUES } from '../../content/characters/index.ts';
import { startActivity } from '../../core/activities.ts';
import { step } from '../../core/behavior/engine.ts';
import { bandOf } from '../../core/mood.ts';
import { supportOf } from '../../core/physics.ts';
import { artPxDipOf } from '../../core/surfaces.ts';
import type {
  ActivityId,
  BehaviorKind,
  CharacterId,
  CoreEvent,
  CoreState,
  DesktopWindow,
  Placement,
  StepResult,
} from '../../core/types.ts';
import { ownValue } from '../../shared/own.ts';
import type { ChatCoreEvent, CoreTransition } from '../stage/controller.ts';
import { CAPTURE_BACKDROPS, composeShot, type Composite, type Edge } from './capture.ts';
import {
  CHAT_TURN,
  scenarioFolderOf,
  scenarioPhaseOf,
  SCENARIO_SEED,
  scenarioArg,
  scenarioIndex,
  scenarioProblems,
  scenarioStart,
  switchHalves,
  type Phase,
  type Scenario,
} from './scenarios.ts';

/** What the scenarios need from the stage controller. */
export interface ScenarioStage {
  readonly core: CoreState | undefined;
  readonly active: CharacterId | undefined;
  runCore(transition: CoreTransition): void;
  /** The chat controller's and turn runner's way into the core (M2-07). */
  chatEvent(event: ChatCoreEvent): void;
  requestSwitch(id: CharacterId): void;
  onWindows(windows: readonly DesktopWindow[]): void;
}

export interface ScenarioDeps {
  readonly stage: () => BrowserWindow | undefined;
  readonly controller: ScenarioStage;
  /** Characters in roster order (the switch targets). */
  readonly roster: readonly CharacterId[];
  /** Called once every character is done. */
  readonly quit: () => void;
}

/** After launch: the stage page has loaded and the first character stands. */
const DELAY_MS = 4_000;
const POLL_MS = 20;
/** Longest any awaited phase may take to begin (a switch: load + a 3-s walk-off + a 3-s walk-in, plus slack). */
const PHASE_TIMEOUT_MS = 12_000;
/** The fake window of the sit scenario (overlay fractions): wide, its top a bit below the middle. */
const SCENARIO_WINDOW_ID = 'dev-scenario-window';
const FAKE_WINDOW = { left: 0.2, top: 0.55, width: 0.6 } as const;
/**
 * Fling from the floor: up and to the right, art px/s (under `PHYSICS.flingMaxArtS`), so every scale throws the same
 * arc in art px; turned into DIP/s at the release (`artPxDipOf`).
 */
const FLING_ART_S = { vx: 400, vy: -700 } as const;
/** Where the walk-off switch starts: this many art px in from the right side (≤ 36 walks off, D-29). */
const NEAR_SIDE_ART = 30;
/** Zzz frames shot (3 fps strip): mid-frame 0, 2 and 4. */
const ZZZ_SHOTS_MS = [167, 833, 1_500] as const;
/** Contact sheet: gap between cells, device px. */
const SHEET_GAP = 8;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const isResting = (kind: BehaviorKind | undefined): boolean =>
  kind === 'idle' || kind === 'activity' || kind === 'sit_edge';

/** `first`, then `next` on its state; the effects in order. */
function andThen(first: StepResult, next: (state: CoreState) => StepResult): StepResult {
  const second = next(first.state);
  return { state: second.state, effects: [...first.effects, ...second.effects] };
}

/** An event through the engine, as a transition. */
const event =
  (e: CoreEvent): CoreTransition =>
  (state, now) =>
    step(state, e, now);

/** Starts the one activity `id` from the character's own catalogue (picked by the core, its draws from the seed). */
const only =
  (id: ActivityId) =>
  (state: CoreState, now: number): StepResult => {
    const catalogue = ownValue(ACTIVITY_CATALOGUES, state.character.id) ?? SHARED_ACTIVITIES;
    return startActivity(state, now, {
      band: bandOf(state.mood, now),
      catalogue: catalogue.filter((def) => def.id === id),
    });
  };

const floorAt = (state: CoreState, x: number): Placement => ({
  surface: { kind: 'floor' },
  x,
  y: state.world.workArea.height,
});

/** A run of one scenario for one character: its shots and its behaviour timeline. */
class Run {
  readonly shots: string[] = [];
  readonly composites: (Composite | undefined)[] = [];
  readonly timeline: Phase[] = [];
  readonly problems: string[] = [];
  readonly #deps: ScenarioDeps;
  readonly #dir: string;
  #seen: CoreState['behavior'] | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: ScenarioDeps, dir: string) {
    this.#deps = deps;
    this.#dir = dir;
  }

  get core(): CoreState | undefined {
    return this.#deps.controller.core;
  }

  record(): void {
    const core = this.core;
    if (!core || core.behavior === this.#seen) return;
    this.#seen = core.behavior;
    this.timeline.push(scenarioPhaseOf(core));
  }

  start(): void {
    this.record();
    this.#timer = setInterval(() => {
      this.record();
    }, POLL_MS);
  }

  stop(): void {
    clearInterval(this.#timer);
    this.record();
  }

  run(transition: CoreTransition): void {
    this.#deps.controller.runCore(transition);
    this.record();
  }

  /**
   * The scenario's fixed start at `where` (`scenarioStart`), then `next` in the same step if given. False when it did
   * not start (the core refused it, or no core runs): the reason goes into `problems` and the script stops there.
   */
  begin(where: (state: CoreState) => Placement, next?: CoreTransition): boolean {
    // Set by the transition, which `runCore` runs synchronously when a core is on stage.
    const outcome: { failure: string | undefined } = { failure: 'no core on stage' };
    this.run((state, now) => {
      const start = scenarioStart(state, where(state), now);
      outcome.failure = start.ok ? undefined : start.reason;
      if (!start.ok) return { state, effects: [] };
      return next ? andThen(start.step, (s) => next(s, now)) : start.step;
    });
    if (outcome.failure !== undefined) this.problems.push(outcome.failure);
    return outcome.failure === undefined;
  }

  /** Polls until `ok` holds (true) or `PHASE_TIMEOUT_MS` passes (false, noted as a problem). */
  async until(what: string, ok: (core: CoreState) => boolean): Promise<boolean> {
    for (let waited = 0; waited < PHASE_TIMEOUT_MS; waited += POLL_MS) {
      const core = this.core;
      if (core && ok(core)) return true;
      await wait(POLL_MS);
    }
    this.problems.push(`timed out waiting for ${what}`);
    return false;
  }

  async shot(label: string, edge?: Omit<Edge, 'scaleFactor'>): Promise<void> {
    const win = this.#deps.stage();
    const core = this.core;
    if (!win || !core) return;
    const name = `${String(this.shots.length + 1).padStart(2, '0')}-${label}`;
    const image = await win.webContents.capturePage();
    const full = edge === undefined ? undefined : { ...edge, scaleFactor: core.world.scaleFactor };
    this.shots.push(name);
    this.composites.push(composeShot(image, this.#dir, name, full));
  }
}

type Script = (run: Run, deps: ScenarioDeps, next: CharacterId) => Promise<void>;

const walk: Script = async (run) => {
  if (!run.begin((state) => floorAt(state, state.world.workArea.width / 2), only('stroll'))) return;
  await wait(120);
  await run.shot('turn');
  if (!(await run.until('walk', (c) => c.behavior.kind === 'walk'))) return;
  await wait(300);
  await run.shot('walk-a');
  await wait(900);
  await run.shot('walk-b');
  if (!(await run.until('turn back', (c) => c.behavior.kind === 'turn' && c.behavior.then.kind === 'front'))) return;
  await wait(100);
  await run.shot('turn-back');
  await run.until('rest', (c) => isResting(c.behavior.kind));
  await wait(300);
  await run.shot('end');
};

const sit: Script = async (run, deps) => {
  const core = run.core;
  if (!core) return;
  const { width, height } = core.world.workArea;
  const top = Math.round(height * FAKE_WINDOW.top);
  const rect = {
    x: Math.round(width * FAKE_WINDOW.left),
    y: top,
    width: Math.round(width * FAKE_WINDOW.width),
    height: height - top,
  };
  deps.controller.onWindows([{ id: SCENARIO_WINDOW_ID, rect }]);
  const onTop: Placement = {
    surface: { kind: 'window_top', id: SCENARIO_WINDOW_ID, left: rect.x, right: rect.x + rect.width, y: top },
    x: width / 2,
    y: top,
  };
  // Re-homed onto the segment the core computes for that window (`supportOf`), as a landing would.
  if (!run.begin((state) => supportOf(state.world, onTop) ?? floorAt(state, width / 2))) return;
  await wait(400);
  await run.shot('stand', { y: top, marker: false });
  run.run(only('sit'));
  await wait(500);
  await run.shot('sit-a', { y: top, marker: true });
  await wait(1_500);
  await run.shot('sit-b', { y: top, marker: false });
  // The window goes away under the sitter: the core drops it to the floor.
  deps.controller.onWindows([]);
  if (!(await run.until('fall', (c) => c.behavior.kind === 'fall'))) return;
  await wait(150);
  await run.shot('fall');
  if (!(await run.until('land', (c) => c.behavior.kind === 'land'))) return;
  await run.shot('land');
  await run.until('rest', (c) => isResting(c.behavior.kind));
  await wait(300);
  await run.shot('end');
};

const fling: Script = async (run) => {
  if (!run.begin((state) => floorAt(state, state.world.workArea.width * 0.3))) return;
  await wait(300);
  await run.shot('start');
  run.run(event({ type: 'input', input: { kind: 'drag-start' } }));
  await wait(300);
  await run.shot('drag');
  // Released where the stage shows it (the floor), thrown up and to the right.
  run.run((state, now) => {
    const { x, y } = state.pos;
    const dip = artPxDipOf(state.world);
    const input = { kind: 'drag-end', x, y, vx: FLING_ART_S.vx * dip, vy: FLING_ART_S.vy * dip } as const;
    return step(state, { type: 'input', input }, now);
  });
  await wait(120);
  await run.shot('fall-a');
  await wait(250);
  await run.shot('fall-b');
  if (!(await run.until('land', (c) => c.behavior.kind === 'land'))) return;
  await run.shot('land');
  await run.until('rest', (c) => isResting(c.behavior.kind));
  await wait(300);
  await run.shot('end');
};

const sleep: Script = async (run) => {
  if (!run.begin((state) => floorAt(state, state.world.workArea.width / 2))) return;
  await wait(300);
  await run.shot('awake');
  // The idle override: a report past the sleep threshold (the real idle sensor is muted for the run).
  run.run(event({ type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }));
  let waited = 0;
  for (const at of ZZZ_SHOTS_MS) {
    await wait(at - waited);
    waited = at;
    await run.shot(`sleep-${String(at)}`);
  }
  // A click on the sleeper: the wake startle.
  run.run(event({ type: 'input', input: { kind: 'click' } }));
  await wait(300);
  await run.shot('wake');
  await run.until('rest', (c) => isResting(c.behavior.kind));
  await wait(300);
  await run.shot('end');
};

/** Requests a switch to `id` and waits until it stands on stage at rest, nothing pending. */
async function switchTo(run: Run, deps: ScenarioDeps, id: CharacterId): Promise<boolean> {
  if (deps.controller.active === id && run.core?.switching === null && isResting(run.core.behavior.kind)) return true;
  deps.controller.requestSwitch(id);
  return run.until(
    `${id} on stage`,
    (c) => deps.controller.active === id && c.character.id === id && c.switching === null && isResting(c.behavior.kind),
  );
}

const switching: Script = async (run, deps, next) => {
  const self = run.core?.character.id;
  if (self === undefined) return;
  // 1: walk-off from near the right side.
  if (!run.begin((state) => floorAt(state, state.world.workArea.width - NEAR_SIDE_ART * artPxDipOf(state.world))))
    return;
  await wait(300);
  await run.shot('walk-start');
  deps.controller.requestSwitch(next);
  if (!(await run.until('walk-off turn', (c) => c.behavior.kind === 'switch_out'))) return;
  await wait(100);
  await run.shot('walk-out-turn');
  if (
    !(await run.until(
      'walk-off',
      (c) => c.behavior.kind === 'switch_out' && c.behavior.mode === 'walk' && c.behavior.leg === 'walk',
    ))
  )
    return;
  await wait(1_000);
  await run.shot('walk-out');
  if (!(await run.until('walk-in', (c) => c.behavior.kind === 'switch_in'))) return;
  await wait(1_000);
  await run.shot('walk-in');
  if (!(await run.until('arrival', (c) => c.character.id === next && isResting(c.behavior.kind)))) return;
  await wait(200);
  await run.shot('walk-arrived');
  // Back to this character (not shot), then 2: a poof from mid-floor.
  if (!(await switchTo(run, deps, self))) return;
  if (!run.begin((state) => floorAt(state, state.world.workArea.width / 2))) return;
  await wait(300);
  await run.shot('poof-start');
  deps.controller.requestSwitch(next);
  if (!(await run.until('poof out', (c) => c.behavior.kind === 'switch_out'))) return;
  // D-33: one shot aimed mid each cover frame, timed from the cloud's start (the core's `since`, main's clock); a
  // capture takes tens of ms, so each is named by the frame it actually started in.
  const since = run.core?.behavior.since ?? Date.now();
  const frameMs = 1_000 / COVER_PLAY.fps;
  for (let k = 0; k < COVER_PLAY.frames; k++) {
    const target = since + (k + 0.5) * frameMs;
    if (target > Date.now()) await wait(target - Date.now());
    const elapsed = Date.now() - since;
    if (elapsed >= SWITCH_POOF.coverMs) break;
    await run.shot(`poof-f${String(Math.floor(elapsed / frameMs))}-${elapsed.toFixed(0)}ms`);
  }
  await run.until('arrival', (c) => c.character.id === next && isResting(c.behavior.kind));
  await wait(300);
  await run.shot('poof-arrived');
};

/** Into each beat before its shot: past the pose change, well inside the shortest beat (the emotion hold). */
const BEAT_SHOT_MS = 400;

const chat: Script = async (run, deps) => {
  if (!run.begin((state) => floorAt(state, state.world.workArea.width / 2))) return;
  const body = (event: ChatCoreEvent): void => {
    deps.controller.chatEvent(event);
    run.record();
  };
  await wait(300);
  body({ type: 'chat', op: 'open', side: CHAT_TURN.side });
  await wait(BEAT_SHOT_MS);
  await run.shot('listen');
  body({ type: 'turn', phase: 'thinking' });
  await wait(BEAT_SHOT_MS);
  await run.shot('think');
  body({ type: 'turn', phase: 'talking', emotion: CHAT_TURN.emotion });
  await wait(BEAT_SHOT_MS);
  await run.shot('emotion');
  // The emotion beat ends after `CHAT_EMOTION_HOLD_MS`; the talk body has no deadline.
  if (!(await run.until('talk', (c) => c.behavior.kind === 'chat' && c.behavior.until === null))) return;
  await wait(BEAT_SHOT_MS);
  await run.shot('talk');
  body({ type: 'turn', phase: 'done', action: CHAT_TURN.action });
  await wait(BEAT_SHOT_MS);
  await run.shot('action');
  // The action holds for its `holdMs`, then the body attends.
  if (!(await run.until('attending', (c) => c.behavior.kind === 'chat' && c.behavior.phase === 'listening'))) return;
  await wait(BEAT_SHOT_MS);
  await run.shot('attend');
  body({ type: 'chat', op: 'close' });
  await run.until('rest', (c) => isResting(c.behavior.kind));
  await wait(300);
  await run.shot('end');
};

const SCRIPTS: Readonly<Record<Scenario, Script>> = { walk, sit, fling, sleep, switch: switching, chat };

/** Rows light + dark per character, one column per shot; cells top-left aligned on their backdrop. */
function writeSheet(path: string, rows: readonly (readonly (Composite | undefined)[])[]): void {
  const cells = rows.flat().filter((c) => c !== undefined);
  if (cells.length === 0) return;
  const cellW = Math.max(...cells.map((c) => c.width));
  const cellH = Math.max(...cells.map((c) => c.height));
  const cols = Math.max(...rows.map((r) => r.length));
  const width = cols * (cellW + SHEET_GAP) + SHEET_GAP;
  const height = rows.length * 2 * (cellH + SHEET_GAP) + SHEET_GAP;
  const out = Buffer.alloc(width * height * 4, 0xff);
  rows.forEach((row, r) => {
    (['light', 'dark'] as const).forEach((backdrop, b) => {
      const top = SHEET_GAP + (r * 2 + b) * (cellH + SHEET_GAP);
      const [red, green, blue] = CAPTURE_BACKDROPS[backdrop];
      row.forEach((cell, c) => {
        const left = SHEET_GAP + c * (cellW + SHEET_GAP);
        for (let y = 0; y < cellH; y++) {
          for (let x = 0; x < cellW; x++) {
            const d = ((top + y) * width + left + x) * 4;
            const inside = cell !== undefined && x < cell.width && y < cell.height;
            if (inside) cell[backdrop].copy(out, d, (y * cell.width + x) * 4, (y * cell.width + x) * 4 + 4);
            else [out[d], out[d + 1], out[d + 2]] = [blue, green, red];
          }
        }
      });
    });
  });
  writeFileSync(path, nativeImage.createFromBitmap(out, { width, height }).toPNG());
}

/** `<root>/index.md`: one link per scenario folder captured so far. */
function writeRootIndex(root: string): void {
  const done = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const lines = [
    '# M1-33 capture scenarios',
    '',
    ...done.map((name) => `- [${name}](${name}/index.md) · [sheet](${name}/sheet.png)`),
    '',
  ];
  writeFileSync(join(root, 'index.md'), lines.join('\n'));
}

/** Dev `--capture-scenario=<name>` with `--capture-stage=<root>` (M1-33): see the module comment. */
export function captureScenarioForDev(deps: ScenarioDeps, raw: string, root: string): void {
  const arg = scenarioArg(raw);
  if (arg.kind !== 'scenario') {
    if (arg.kind === 'error') console.error(`[dev] ${arg.error}`);
    return;
  }
  const { scenario } = arg;
  const dir = join(root, scenario);
  const script = SCRIPTS[scenario];
  const run = async (): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    const results = [];
    const sheet: (Composite | undefined)[][] = [];
    for (const [index, id] of deps.roster.entries()) {
      const next = deps.roster[(index + 1) % deps.roster.length] ?? id;
      const one = new Run(deps, join(dir, scenarioFolderOf(id)));
      if (!(await switchTo(one, deps, id))) {
        console.warn(`[dev] scenario ${scenario}: ${id} never came on stage`);
        results.push({ id, timeline: [], problems: one.problems, shots: [] });
        continue;
      }
      const t0 = Date.now();
      one.start();
      await script(one, deps, next);
      one.stop();
      const problems = [...one.problems, ...scenarioProblems(scenario, one.timeline)];
      const timeline = one.timeline.map((p) => ({
        ...p,
        since: p.since - t0,
        until: p.until === null ? null : p.until - t0,
      }));
      results.push({
        id,
        shots: one.shots,
        problems,
        timeline,
        ...(scenario === 'switch' ? { switches: switchHalves(one.timeline) } : {}),
      });
      sheet.push(one.composites);
      console.log(`[dev] scenario ${scenario}: ${id} ${problems.length === 0 ? 'ok' : problems.join('; ')}`);
    }
    const world = deps.controller.core?.world;
    writeFileSync(
      join(dir, 'timings.json'),
      JSON.stringify(
        {
          scenario,
          seed: SCENARIO_SEED,
          note: 'times in ms from each character run start (main clock); switches: walkMs = walking only (D-29 bounds it)',
          world: world && { workArea: world.workArea, scale: world.scale, scaleFactor: world.scaleFactor },
          characters: results,
        },
        null,
        2,
      ),
    );
    writeFileSync(join(dir, 'index.md'), scenarioIndex(scenario, results));
    writeSheet(join(dir, 'sheet.png'), sheet);
    writeRootIndex(root);
    console.log(`[dev] scenario ${scenario} captured to ${dir}`);
  };
  setTimeout(() => {
    run()
      .catch((error: unknown) => {
        console.error(`[dev] scenario capture failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      })
      .finally(deps.quit);
  }, DELAY_MS);
}
