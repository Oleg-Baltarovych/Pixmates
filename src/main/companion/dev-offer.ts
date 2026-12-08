// Which dev tools a chat turn may offer (`ChatDevPort.offer`, core `planTurn` `dev`; M4-15). Gated off as a whole by
// `DEV_TOOLS_WIRED` until the chat can show what the tools make (M4-15 ai review): `chat:handoff` and the widened
// trace enum are wired (M4-16); the draft card and the trace names on the page are M4-18. Until then a turn offers no
// dev tool; `explain-ci` still attaches its failure (`ChatTurns`, not this gate).
import type { DevOffer } from '../../core/ai/turn.ts';

/**
 * M4-18 flips this with the handoff card (plan M4-16 / M4-18 rows: M4-16 wired `chat:handoff` and the trace enum but
 * kept it shut, since nothing on the page shows a draft yet). Tests open the gate through `devOfferOf`'s `wired` argument.
 */
export const DEV_TOOLS_WIRED: boolean = false;

/** The dev features the offer reads (`settings.json` `dev`). */
export interface DevFeatures {
  readonly hooks: boolean;
  readonly mcp: boolean;
  readonly ci: boolean;
}

const NONE: DevOffer = { ciFailure: false, handoff: false, status: false };

/** The offer from the stored features and whether the CI watcher holds a failure; all off while the gate is shut. */
export function devOfferOf(dev: DevFeatures, hasFailure: boolean, wired: boolean = DEV_TOOLS_WIRED): DevOffer {
  if (!wired) return NONE;
  return { ciFailure: dev.ci && hasFailure, handoff: dev.mcp, status: dev.hooks || dev.ci };
}
