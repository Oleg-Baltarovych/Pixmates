// Which dev tools a chat turn may offer (`ChatDevPort.offer`, core `planTurn` `dev`; M4-15). Gated off as a whole by
// `DEV_TOOLS_WIRED` until the chat can show what the tools make (M4-15 ai review): the draft card needs `chat:handoff`
// (M4-16) and the handoff card (M4-18), and a dev tool's call needs the widened trace enum (M4-16) to leave a visible
// trace. Until then a turn offers no dev tool; `explain-ci` still attaches its failure (`ChatTurns`, not this gate).
import type { DevOffer } from '../../core/ai/turn.ts';

/**
 * M4-16 flips this once `chat:handoff` and the trace enum are wired (plan M4-16 row); M4-18 adds the card. Tests open
 * the gate through `devOfferOf`'s `wired` argument.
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
