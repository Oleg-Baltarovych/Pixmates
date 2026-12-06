// Dev signals (plan M4 Design → Core, M4-03): what main tells the core about the user's Claude Code sessions (hooks →
// session slots), the watched CI run, a taken handoff and MCP calls. Plain data, one discriminated union keyed by
// `source` + `kind`; each maps to one `DEV_REACTIONS` row (`content/dev.ts`) through `reactionKeyOf`, or to none
// (`DEV_FACT_ONLY`: it only updates the facts). Texts (an MCP `say`, a notify title, a CI job name) never enter the
// core: main keeps them and fills the notice (M4-04 `Notice`).
import type { ChatEmotion } from '../../content/ai-actions.ts';
import { DEV_REACTIONS, type DevReactionKey, type DevSignalKey } from '../../content/dev.ts';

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
