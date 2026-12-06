// Dev signals (plan M4 Design → Core, M4-03): what main tells the core about the user's Claude Code sessions (hooks →
// session slots), the watched CI run, a taken handoff and MCP calls. Plain data, one discriminated union keyed by
// `source` + `kind`; each maps to one `DEV_REACTIONS` row (`content/dev.ts`) through `reactionKeyOf`, or to none
// (`DEV_FACT_ONLY`: it only updates the facts). Texts (an MCP `say`, a notify title, a CI job name) never enter the
// core: main keeps them and fills the notice (`Notice`, M4-04).
import type { ChatEmotion } from '../../content/ai-actions.ts';
import { DEV_REACTIONS, type DevLineMoment, type DevReactionKey, type DevSignalKey } from '../../content/dev.ts';

/** Opaque Claude Code session slot minted by main (never the session id itself; ≤ `DEV_SLOT_ID_MAX` chars). */
export type SlotId = string;

export const AGENT_KINDS = [
  'session-start',
  'needs-you',
  'done',
  'failed',
  'helpers-start',
  'helpers-stop',
  'session-end',
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const CI_KINDS = ['running', 'red', 'green'] as const;
export type CiKind = (typeof CI_KINDS)[number];

export const NOTIFY_LEVELS = ['info', 'warn', 'error'] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

/**
 * A GitHub Actions run id (positive integer). M4-05 brands the ids its tracker mints (`WatchedRunId`); here it only
 * keys the CI dedup (red once per run).
 */
export type RunId = number;

export type DevSignal =
  | { readonly source: 'agent'; readonly kind: AgentKind; readonly slot: SlotId }
  | { readonly source: 'ci'; readonly kind: CiKind; readonly runId: RunId }
  | { readonly source: 'handoff'; readonly kind: 'taken' }
  | { readonly source: 'mcp'; readonly kind: 'emote'; readonly emotion: ChatEmotion }
  | { readonly source: 'mcp'; readonly kind: 'say' }
  | { readonly source: 'mcp'; readonly kind: 'notify'; readonly level: NotifyLevel };

export type DevSource = DevSignal['source'];

/** Line moments told as a plain character line; `ciRed` and `handoffTaken` have notice kinds of their own. */
export type ChatterMoment = Exclude<DevLineMoment, 'ciRed' | 'handoffTaken'>;

/**
 * What a dev signal asks main to tell (M4-04; main fills the text and shows it, M4-17). Character lines (`line`,
 * `ci-red`, `handoff-taken`) are the character's own voice and keep the global line gap; `quote` (an MCP `say`) and
 * `notify` are the agent's words, shown with their source. `ci-red` names the run main's watcher reported.
 */
export type Notice =
  | { readonly kind: 'line'; readonly moment: ChatterMoment }
  | { readonly kind: 'ci-red'; readonly runId: RunId }
  | { readonly kind: 'handoff-taken' }
  | { readonly kind: 'quote' }
  | { readonly kind: 'notify'; readonly level: NotifyLevel };

/** The signal's `source.kind` key. */
export function devKeyOf(signal: DevSignal): DevSignalKey {
  switch (signal.source) {
    case 'agent':
      return `agent.${signal.kind}`;
    case 'ci':
      return `ci.${signal.kind}`;
    case 'handoff':
      return `handoff.${signal.kind}`;
    case 'mcp':
      return `mcp.${signal.kind}`;
  }
}

const hasRow = (key: DevSignalKey): key is DevReactionKey => Object.hasOwn(DEV_REACTIONS, key);

/** The signal's `DEV_REACTIONS` row key; null for a fact-only signal (`DEV_FACT_ONLY`), which never reacts. */
export function reactionKeyOf(signal: DevSignal): DevReactionKey | null {
  const key = devKeyOf(signal);
  return hasRow(key) ? key : null;
}
