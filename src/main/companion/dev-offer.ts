// Which dev tools a chat turn may offer (`ChatDevPort.offer`, core `planTurn` `dev`; M4-15). Gated as a whole by
// `DEV_TOOLS_WIRED`, shut until the chat could show what the tools make (M4-15 ai review): `chat:handoff` and the
// widened trace enum (M4-16), the draft card and the trace names on the page (M4-18, gate open). `explain-ci` attaches
// its failure either way (`ChatTurns`, not this gate).
import type { DevOffer } from '../../core/ai/turn.ts';

/** Open since M4-18 (the handoff card and the dev trace names show); tests shut it through `devOfferOf`'s `wired`. */
export const DEV_TOOLS_WIRED: boolean = true;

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
