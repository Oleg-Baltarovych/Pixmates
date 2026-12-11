// Dev capture scenarios, pure part (plan M1-33; dev only, loaded with `capture-scenario.ts` behind the dev gate). The
// scenarios run the real core: each starts from a fixed state (`initialState` with `SCENARIO_SEED` at a chosen spot),
// then the core moves on by itself or through scripted core events. What the core did is recorded as a timeline of
// behaviour phases; this module turns it into the switch half timings (D-29) and the behaviour checks of a run.
import { AI_ACTIONS, CHAT_BODY, type AiActionId } from '../../content/ai-actions.ts';
import { SWITCH_WALK_MAX_MS } from '../../content/behavior.ts';
import { sensingChange } from '../../core/sensing.ts';
import { initialState } from '../../core/state.ts';
import type { DevReactionKey } from '../../content/dev.ts';
import type {
  AnimName,
  BehaviorKind,
  CharacterId,
  ChatPhase,
  ChatSide,
  CoreState,
  Placement,
  StepResult,
  SurfaceKind,
  SwitchMode,
} from '../../core/types.ts';

export const CAPTURE_SCENARIOS = ['walk', 'sit', 'fling', 'sleep', 'switch', 'chat', 'dev'] as const;
export type Scenario = (typeof CAPTURE_SCENARIOS)[number];

/** Every scenario starts from this seed, so a character's run is the same each time (and the same spot for all 8). */
export const SCENARIO_SEED = 33;

/**
 * The `chat` scenario's mock turn (plan M2-30): the bubble side, the reply's emotion and its action, sent as the body
 * events main's turn runner sends (`chat/turns.ts`), never a model call. `happy` and `wave` are in every built-in pack
 * and differ from the think / talk / attending bodies, so each beat shows.
 */
export const CHAT_TURN: {
  readonly side: ChatSide;
  readonly emotion: AnimName;
  readonly action: AiActionId;
} = { side: 'right', emotion: 'happy', action: 'wave' };

export type ScenarioArg =
  | { readonly kind: 'none' }
  | { readonly kind: 'scenario'; readonly scenario: Scenario }
  | { readonly kind: 'error'; readonly error: string };

const isScenario = (raw: string): raw is Scenario => (CAPTURE_SCENARIOS as readonly string[]).includes(raw);

/** `--capture-scenario=<name>`: absent, one of `CAPTURE_SCENARIOS`, or an error naming them. */
export function scenarioArg(raw: string | undefined): ScenarioArg {
  if (raw === undefined) return { kind: 'none' };
  if (isScenario(raw)) return { kind: 'scenario', scenario: raw };
  return { kind: 'error', error: `--capture-scenario wants one of ${CAPTURE_SCENARIOS.join('|')}` };
}

export type ScenarioStart =
  { readonly ok: true; readonly step: StepResult } | { readonly ok: false; readonly reason: string };

/**
 * The fixed start of a scenario: the core's own first state (`initialState`, `SCENARIO_SEED`) for the character on
 * stage, in the current world and mood, standing idle at `placement` with nothing due (the scenario says what happens
 * next). Shown at once; click-through and the sensor cadence follow the new state. A start the core refuses comes back
 * with its reason, so the run records it as a problem instead of capturing whatever was on stage.
 */
export function scenarioStart(state: CoreState, placement: Placement, now: number): ScenarioStart {
  const fresh = initialState({
    seed: SCENARIO_SEED,
    character: { id: state.character.id, anims: state.character.anims },
    world: state.world,
    mood: state.mood,
    now,
  });
  if (!fresh.ok) return { ok: false, reason: `the core refused the scenario start: ${fresh.reason}` };
  const { idle } = fresh.state.character;
  const next: CoreState = {
    ...fresh.state,
    character: state.character,
    pos: placement,
    behavior: { kind: 'idle', anim: idle, since: now, until: null },
    wakeAt: null,
  };
  const { x, y } = placement;
  return {
    ok: true,
    step: {
      state: next,
      effects: [
        { type: 'Show', anim: idle, facing: 'front', playback: 'fwd', motion: { kind: 'still', x, y } },
        { type: 'SetHitThrough', ignore: next.hitThrough },
        ...sensingChange(state, next),
      ],
    },
  };
}

/** One behaviour as the core held it: who, where, and when (`until` null = until an event ends it). */
export interface Phase {
  readonly kind: BehaviorKind;
  readonly character: CharacterId;
  readonly surface: SurfaceKind;
  readonly since: number;
  readonly until: number | null;
  /** Switch phases: how the half runs. */
  readonly mode?: SwitchMode;
  /** A walking `switch_out`: its turn or its walk. */
  readonly leg?: 'turn' | 'walk';
  /** A `chat` phase: where the turn is and the anim shown (an emotion beat and the talk body are both `talking`). */
  readonly chat?: ChatPhase;
  readonly anim?: AnimName;
  /** A `react` phase: the cursor gesture or the dev reaction row it runs (M4-22). */
  readonly reaction?: string;
}

export function scenarioPhaseOf({ behavior, character, pos }: CoreState): Phase {
  return {
    kind: behavior.kind,
    character: character.id,
    surface: pos.surface.kind,
    since: behavior.since,
    until: behavior.until,
    ...(behavior.kind === 'switch_out' || behavior.kind === 'switch_in' ? { mode: behavior.mode } : {}),
    ...(behavior.kind === 'switch_out' && behavior.mode === 'walk' ? { leg: behavior.leg } : {}),
    ...(behavior.kind === 'chat' ? { chat: behavior.phase, anim: behavior.anim } : {}),
    ...(behavior.kind === 'react' ? { reaction: behavior.reaction, anim: behavior.anim } : {}),
  };
}

export interface Half {
  readonly mode: SwitchMode;
  /** The whole half: a walk-off from its turn to the commit, a walk-in to its arrival, a poof its smoke. */
  readonly ms: number;
  /** Walking only (the turn not counted): what `SWITCH_WALK_MAX_MS` bounds. */
  readonly walkMs: number;
}

export interface SwitchTiming {
  readonly from: CharacterId;
  readonly to: CharacterId;
  readonly out: Half;
  readonly in: Half;
  /** Both walks within `SWITCH_WALK_MAX_MS` (D-29: «до 3 с» per half). */
  readonly withinWalkMax: boolean;
}

const lasted = ({ since, until }: Phase): number => (until === null ? 0 : until - since);

/** Each switch in `timeline`: its leaving half (consecutive `switch_out` phases) and the `switch_in` after it. */
export function switchHalves(timeline: readonly Phase[]): readonly SwitchTiming[] {
  const timings: SwitchTiming[] = [];
  let out: Phase[] = [];
  for (const phase of timeline) {
    if (phase.kind === 'switch_out') {
      out.push(phase);
      continue;
    }
    const first = out[0];
    if (phase.kind === 'switch_in' && first !== undefined) {
      const outHalf: Half = {
        mode: first.mode ?? 'poof',
        ms: out.reduce((sum, p) => sum + lasted(p), 0),
        walkMs: out.filter((p) => p.leg === 'walk').reduce((sum, p) => sum + lasted(p), 0),
      };
      const inMode = phase.mode ?? 'poof';
      const inHalf: Half = { mode: inMode, ms: lasted(phase), walkMs: inMode === 'walk' ? lasted(phase) : 0 };
      timings.push({
        from: first.character,
        to: phase.character,
        out: outHalf,
        in: inHalf,
        withinWalkMax: outHalf.walkMs <= SWITCH_WALK_MAX_MS && inHalf.walkMs <= SWITCH_WALK_MAX_MS,
      });
    }
    out = [];
  }
  return timings;
}

/** One expected phase: its name in a problem and the test. */
interface Expected {
  readonly label: string;
  readonly is: (phase: Phase) => boolean;
}

const ofKind = (kind: BehaviorKind): Expected => ({ label: kind, is: (phase) => phase.kind === kind });

const ofChat = (chat: ChatPhase, anim: AnimName): Expected => ({
  label: `${chat} ${anim}`,
  is: (phase) => phase.kind === 'chat' && phase.chat === chat && phase.anim === anim,
});

/** Whether `expected` appear in `timeline` in this order (other phases may come between them). */
function inOrder(timeline: readonly Phase[], expected: readonly Expected[]): string | undefined {
  const labels = expected.map((e) => e.label);
  let at = 0;
  for (const [i, { is }] of expected.entries()) {
    const found = timeline.findIndex((phase, index) => index >= at && is(phase));
    if (found < 0) {
      return i === 0
        ? `expected ${labels.join(' → ')}`
        : `expected ${labels.slice(i).join(' → ')} after ${labels.slice(0, i).join(' → ')}`;
    }
    at = found + 1;
  }
  return undefined;
}

/**
 * The `dev` scenario's reactions in the order it sends their signals (M4-22): Claude Code hook signals on their own
 * session slots — the first a fact-only hook that greets its new session (M4-25 finding 7) — then a CI green and a
 * CI red minted by the real tracker (`ciStep`).
 */
export const DEV_SCENARIO_REACTIONS = [
  'agent.session-start',
  'agent.needs-you',
  'agent.done',
  'agent.failed',
  'agent.helpers-start',
  'ci.green',
  'ci.red',
] as const satisfies readonly DevReactionKey[];

const ofReaction = (reaction: DevReactionKey): Expected => ({
  label: `react ${reaction}`,
  is: (phase) => phase.kind === 'react' && phase.reaction === reaction,
});

/** The chat body through `CHAT_TURN`: attending, think, the emotion beat, talk, the action, attending again. */
// A function, not a module constant: top-level calls would keep this dev module in the production bundle (check-build).
const chatBeats = (): readonly Expected[] => [
  ofChat('listening', CHAT_BODY.attending),
  ofChat('thinking', CHAT_BODY.thinking),
  ofChat('talking', CHAT_TURN.emotion),
  ofChat('talking', CHAT_BODY.talking),
  ofChat('acting', AI_ACTIONS[CHAT_TURN.action].anim),
  ofChat('listening', CHAT_BODY.attending),
];

/** What the run should have shown, as problems (empty = the core behaved as the scenario expects). */
export function scenarioProblems(scenario: Scenario, timeline: readonly Phase[]): readonly string[] {
  const order = (expected: readonly (BehaviorKind | Expected)[]): string[] => {
    const problem = inOrder(
      timeline,
      expected.map((e) => (typeof e === 'string' ? ofKind(e) : e)),
    );
    return problem === undefined ? [] : [problem];
  };
  switch (scenario) {
    case 'walk':
      return order(['turn', 'walk', 'turn']);
    case 'sit': {
      const missing = order(['sit_edge']);
      if (missing.length > 0) return missing;
      return timeline.some((p) => p.kind === 'sit_edge' && p.surface === 'window_top')
        ? []
        : ['sit_edge not on a window top'];
    }
    case 'fling':
      return order(['drag', 'fall', 'land']);
    case 'sleep':
      return order(['sleep', 'react']);
    case 'switch': {
      // One walk-off near a side and one poof mid-floor (in any order; a switch back between them is not checked).
      const modes = switchHalves(timeline).map((half) => half.out.mode);
      return (['walk', 'poof'] as const).flatMap((mode) =>
        modes.includes(mode) ? [] : [`expected a switch that leaves by ${mode}`],
      );
    }
    case 'chat':
      return order(chatBeats());
    case 'dev':
      return order(DEV_SCENARIO_REACTIONS.map(ofReaction));
  }
}

export interface IndexEntry {
  readonly id: CharacterId;
  /** Shot names in order (`<name>-light.png` / `<name>-dark.png` in the character's folder). */
  readonly shots: readonly string[];
  readonly problems: readonly string[];
}

/** The short folder name of a pack id (`pixmates.maid` → `maid`). */
export const scenarioFolderOf = (id: CharacterId): string => id.replace(/^pixmates\./, '');

/** `<scenario>/index.md`: per character its shots over light and dark, and what the behaviour check found. */
export function scenarioIndex(scenario: Scenario, entries: readonly IndexEntry[]): string {
  const lines = [
    `# M1-33 capture: ${scenario}`,
    '',
    'Contact sheet: [sheet.png](sheet.png) · timings: [timings.json](timings.json)',
    '',
  ];
  for (const { id, shots, problems } of entries) {
    const folder = scenarioFolderOf(id);
    lines.push(
      `## ${folder}`,
      '',
      problems.length === 0 ? 'Behaviour check: ok' : `Behaviour check: ${problems.join('; ')}`,
      '',
    );
    for (const backdrop of ['light', 'dark'] as const) {
      lines.push(
        shots.map((shot) => `![${folder} ${shot} ${backdrop}](${folder}/${shot}-${backdrop}.png)`).join(' '),
        '',
      );
    }
  }
  return lines.join('\n');
}
