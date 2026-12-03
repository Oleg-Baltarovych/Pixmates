// Pack, name and motion bounds (SPEC §5.1, §3.2), zod-free so the pure core and the stage renderer can use them
// without pulling zod in (`shared/pack.ts` and `shared/ipc.ts` build their schemas from these).
import {
  CLIPBOARD_MAX,
  MCP_LIMITS,
  STEP_CAP,
  TOOL_RESULT_MAX,
  UNTRUSTED_BLOCK_MAX,
  USER_MESSAGE_MAX,
} from '../content/ai.ts';
import { PHYSICS } from '../content/physics.ts';
import { WALK_TRAVEL } from '../content/stage.ts';
import { MS_PER_S } from './motion.ts';

export const PACK_LIMITS = {
  idMax: 64,
  textMax: 64,
  personaMax: 2000,
  frameMin: 8,
  frameMax: 256,
  framesMax: 64,
  fpsMax: 30,
  animationsMax: 64,
  fallbacksMax: 64,
  /** SPEC §5.1: ≤ 4096 px per texture side. */
  textureMax: 4096,
  /** `scaleRef` ≥ ¾ of the frame height (ADR 009 headroom ≈ 17 %; a tiny scaleRef would blow the sprite up). */
  scaleRefMinRatio: 0.75,
} as const;

/** Longest animation name `ANIM_NAME` (`shared/pack.ts`) admits: 32-char name + `:` + 32-char namespace part. */
export const ANIM_NAME_MAX = 65;

/**
 * |x|, |y| of any point or work-area side, DIP: the bound the core checks its input against (`INPUT_LIMITS.coordDip`)
 * and the IPC contracts admit (plan M1 IPC `drag-end`), so whatever passes IPC is not refused by the core.
 */
export const COORD_MAX_DIP = 16_384;

/** Largest integer sprite scale (`stage:characters`): a sanity cap far above any real clamp (`MAX_HEIGHT_FRACTION`). */
export const SCALE_MAX = 32;

/** Display scale factors Windows offers (100 %–500 %); with `SCALE_MAX` they bound the DIP per art px of any world. */
export const SCALE_FACTOR_RANGE = { min: 1, max: 5 } as const;

/** DIP per art px (`artPxDipOf` = scale / scaleFactor) at the smallest and the largest sprite. */
const ART_PX_DIP = { min: 1 / SCALE_FACTOR_RANGE.max, max: SCALE_MAX / SCALE_FACTOR_RANGE.min } as const;

/**
 * Bounds of a `stage:frame-state` motion (M1-17 review), derived from the content numbers the core plans with, at the
 * extreme DIP per art px in a work area of `COORD_MAX_DIP` (test: tests/unit/shared/motion-limits.test.ts plans real
 * extreme flights and walks and parses them). Zod-free: the stage renderer reads `flingMax` (M1-28).
 */
export const MOTION_LIMITS = {
  /**
   * |vx|, |vy| of a `drag-end` fling, DIP/s: a sanity cap above the fastest throw physics keeps (`flingMaxArtS` at the
   * largest sprite, 51 200). The contract scales a larger one down to it, keeping its direction (`capFling`).
   */
  flingMax: 131_072,
  /** A flight has at most `maxBounces` bounce segments plus the final drop (`core/physics.ts` `planFlight`). */
  pathSegmentsMax: PHYSICS.maxBounces + 1,
  /** Gravity along a flight, DIP/s²: `gravityArtS2` at the largest sprite. */
  gravityMax: PHYSICS.gravityArtS2 * ART_PX_DIP.max,
  /** |v| along a flight, DIP/s: the fastest fling plus a full-height drop (v² ≤ v0² + 2·g·h), largest sprite. */
  speedMax: Math.ceil(
    Math.hypot(
      PHYSICS.flingMaxArtS * ART_PX_DIP.max,
      Math.sqrt(2 * PHYSICS.gravityArtS2 * ART_PX_DIP.max * COORD_MAX_DIP),
    ),
  ),
  /**
   * One flight segment, ms: up and back down at the fastest fling plus a full-height drop from rest, at the weakest
   * gravity (smallest sprite); ≈ 9.6 s.
   */
  segmentMsMax: Math.ceil(
    MS_PER_S *
      ((2 * PHYSICS.flingMaxArtS) / PHYSICS.gravityArtS2 +
        Math.sqrt((2 * COORD_MAX_DIP) / (PHYSICS.gravityArtS2 * ART_PX_DIP.min))),
  ),
  /** DIP per walk stride: `WALK_TRAVEL.pxPerFrame` at the largest sprite. */
  stepDipMax: WALK_TRAVEL.pxPerFrame * ART_PX_DIP.max,
  /** Whole walk strides in one `Show`: a work-area-wide walk at the smallest stride. */
  walkStepsMax: Math.ceil(COORD_MAX_DIP / (WALK_TRAVEL.pxPerFrame * ART_PX_DIP.min)),
  /** Absolute times (`Date.now()` ms): the largest valid JS date. */
  timeMax: 8.64e15,
} as const;

/**
 * A fling scaled down, direction kept, so neither axis exceeds `MOTION_LIMITS.flingMax` (finite input; the contract
 * refuses non-finite). The `stage:input` contract applies it, and the stage before sending (M1-28).
 */
export function capFling(vx: number, vy: number): { readonly vx: number; readonly vy: number } {
  const max = MOTION_LIMITS.flingMax;
  const larger = Math.max(Math.abs(vx), Math.abs(vy));
  if (larger <= max) return { vx, vy };
  const clamp = (v: number): number => Math.min(max, Math.max(-max, (v / larger) * max));
  return { vx: clamp(vx), vy: clamp(vy) };
}

/**
 * Characters a data block adds around its capped text (`main/ai/untrusted.ts` `dataBlock`: the open and close tags
 * with the kind). A sanity reserve for the port bounds below; the M2-09 tests keep every block within cap + this.
 */
export const DATA_BLOCK_RESERVE = 256;

/**
 * Characters of the latest user message outside its typed text and data blocks: the section labels and the state
 * summary (`main/ai/prompt.ts`; a test assembles the worst case against the port).
 */
export const PROMPT_FRAME_RESERVE = 512;

/** Code blocks one assistant message may have a copy button for (`chat:copy{block}`; the chat page reads it). */
export const CODE_BLOCKS_MAX = 32;

/** AI worker port bounds (`shared/ai-worker.ts`, ADR 017 §2): worker messages are untrusted for main. */
export const AI_WORKER_LIMITS = {
  /** Longest duration a worker may report, ms (a cold start or build beyond it is a broken worker, not a number). */
  msMax: 5 * 60_000,
  /** Most model instances `perf-load` builds (one per provider package, with room to grow). */
  perfModelsMax: 8,
  /** A turn id (main's) or a tool call id (the provider's, e.g. `toolu_…`). */
  idMax: 128,
  /** An API key; the same bound as the settings IPC `ai:set-key`. */
  keyMax: 512,
  modelIdMax: 128,
  baseUrlMax: 2_048,
  /**
   * The system prompt (`instructions`): base rules + persona (≤ `PACK_LIMITS.personaMax`) + speech + language only (the
   * state summary and memory facts go into the latest user message, M2-15); far above `STABLE_PREFIX_TOKENS_EST`.
   */
  systemMax: 16_000,
  /** History messages + the new one; history is trimmed by tokens long before this (`HISTORY_MAX_TOKENS`). */
  messagesMax: 64,
  /**
   * One message. The largest is the latest user message (`main/ai/prompt.ts`): the typed text, the clipboard block, the
   * memory facts block, the state summary and the section labels (`PROMPT_FRAME_RESERVE`). A replayed reply is ≤
   * `SAY_MAX` (+ a block frame when tainted).
   */
  messageTextMax:
    USER_MESSAGE_MAX + CLIPBOARD_MAX + UNTRUSTED_BLOCK_MAX + 2 * DATA_BLOCK_RESERVE + PROMPT_FRAME_RESERVE,
  /** One tool result main sends back: a data block of the larger of the built-in and MCP result caps. */
  toolResultTextMax: Math.max(TOOL_RESULT_MAX, MCP_LIMITS.resultMax) + DATA_BLOCK_RESERVE,
  /** Taint sources a turn carries (one `external` plus one per MCP server, with room). */
  taintMax: 32,
  /** A step index is below the largest step cap. */
  stepMax: STEP_CAP.mcp - 1,
  /** Tokens one step may report per counter: a sanity cap far above any context window. */
  tokensMax: 10_000_000,
  /** A provider's `retry-after` on a `busy` end, whole seconds (a larger one is dropped, never clamped; M2-18). */
  retryAfterMaxS: 3_600,
} as const;
