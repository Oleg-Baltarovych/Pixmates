// FX marks over the character (plan M1-29, ART-BIBLE §11.6): where a mark goes, how long it lives and which of its
// frames shows. Pure (no Pixi): `main.ts` draws what these return.
// - Anchor (M1-16 contract): `fx[i]` = frame px from the frame's top-left in the authored facing; a mirrored frame
//   shows it at `mirrorFxX(x, w)`, y kept. A pack without `fx` (imports) gets the top-centre of each frame's opaque
//   bbox, computed once per frame from the atlas alpha mask the stage already keeps for the hit-test.
// - Lifetime: a frame-state lists the live marks (`untilMs` = main's wall clock, or null = until the next `Show` or
//   hide, which main enforces by not listing it again); the stage converts each end once, at receipt.
// - Clock: every mark plays its own strip at its own fps from when it first appeared, so a Zzz over the 2 fps sleep
//   never steps with the body.
// - Covers (D-33): body-sized FX (the switch `poof`) placed from the foot pivot by `FX_COVER_OFFSET_ART`, never
//   mirrored, drawn above the marks and the body; they share the marks' lifetime and clock rules.
import { FX_COVER_OFFSET_ART, FX_MARK_OFFSET_ART } from '../../content/stage.ts';
import type { FramePoint } from '../../shared/pack.ts';
import { mirrorFxX } from './facing.ts';
import { OPAQUE_ALPHA, type AlphaMask } from './hit-test.ts';
import { snapDip } from './anchor.ts';
import { toStageClock } from './motion.ts';
import { frameAt, nextFrameInMs } from './timing.ts';

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const HALF = 2;

/** Top-centre of the opaque bbox of the atlas frame `rect`, frame px; an empty frame → the frame's own top-centre. */
export function opaqueTopCentre(mask: AlphaMask, rect: Rect): FramePoint {
  let left = rect.w;
  let right = -1;
  let top = -1;
  for (let y = 0; y < rect.h; y++) {
    const ay = rect.y + y;
    if (ay < 0 || ay >= mask.height) continue;
    for (let x = 0; x < rect.w; x++) {
      const ax = rect.x + x;
      if (ax < 0 || ax >= mask.width || (mask.alpha[ay * mask.width + ax] ?? 0) < OPAQUE_ALPHA) continue;
      if (top < 0) top = y;
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  if (right < 0) return { x: Math.floor((rect.w - 1) / HALF), y: 0 };
  return { x: Math.floor((left + right) / HALF), y: top };
}

/** The part of a `stage:characters` animation the anchors need. */
export interface AnchorAnim {
  readonly frames: number;
  readonly origin: { readonly x: number; readonly y: number };
  readonly fx?: readonly FramePoint[] | undefined;
}

/** One anchor per frame, authored facing: the manifest's `fx`, else the opaque-bbox top-centre of each frame. */
export function frameAnchors(
  anim: AnchorAnim,
  frameSize: { readonly w: number; readonly h: number },
  mask: AlphaMask,
): readonly FramePoint[] {
  if (anim.fx) return anim.fx;
  const anchors: FramePoint[] = [];
  for (let f = 0; f < anim.frames; f++) {
    anchors.push(
      opaqueTopCentre(mask, { x: anim.origin.x + f * frameSize.w, y: anim.origin.y, w: frameSize.w, h: frameSize.h }),
    );
  }
  return anchors;
}

/** The anchor of frame `index` as drawn (mirrored → `mirrorFxX`, y kept); past the list → its last entry. */
export function shownAnchor(
  anchors: readonly FramePoint[],
  index: number,
  frameW: number,
  mirrored: boolean,
): FramePoint | undefined {
  const point = anchors[Math.min(index, anchors.length - 1)];
  if (!point) return undefined;
  return mirrored ? { x: mirrorFxX(point.x, frameW), y: point.y } : point;
}

/** Where `mark` sits from the FX anchor (`FX_MARK_OFFSET_ART`); a name the table lacks → undefined (not drawn). */
export function markOffsetOf(mark: string): { readonly x: number; readonly y: number } | undefined {
  return hasOffset(mark) ? FX_MARK_OFFSET_ART[mark] : undefined;
}
/** Atlas names are data: own keys only, so `toString` / `__proto__` never resolve. */
const hasOffset = (mark: string): mark is keyof typeof FX_MARK_OFFSET_ART => Object.hasOwn(FX_MARK_OFFSET_ART, mark);

/** Is `name` a cover (D-33)? Own keys only (atlas names are data). */
export const isCoverMark = (name: string): name is keyof typeof FX_COVER_OFFSET_ART =>
  Object.hasOwn(FX_COVER_OFFSET_ART, name);

/** Where cover `name`'s centre px sits from the foot pivot (`FX_COVER_OFFSET_ART`); not a cover → undefined. */
export function coverOffsetOf(name: string): { readonly x: number; readonly y: number } | undefined {
  return isCoverMark(name) ? FX_COVER_OFFSET_ART[name] : undefined;
}

export interface CoverPlacement {
  /** The character's foot pivot, overlay DIP. */
  readonly pivot: { readonly x: number; readonly y: number };
  /** Where the cover's centre px sits from the pivot, art px (`FX_COVER_OFFSET_ART`). */
  readonly offset: { readonly x: number; readonly y: number };
  /** Cover frame size, art px. */
  readonly w: number;
  readonly h: number;
  /** DIP per art px of the character (covers are drawn at its scale). */
  readonly pixelDip: number;
  readonly dpr: number;
}

/**
 * Top-left (overlay DIP, device-px snapped like the body) of a cover frame whose centre px (⌊w/2⌋, ⌊h/2⌋) lands on
 * the foot pivot + offset. Never mirrored: the cloud covers the body box whichever way the character faces.
 */
export function coverTopLeft(p: CoverPlacement): { readonly x: number; readonly y: number } {
  const x = p.offset.x - Math.floor(p.w / HALF);
  const y = p.offset.y - Math.floor(p.h / HALF);
  return { x: snapDip(p.pivot.x + x * p.pixelDip, p.dpr), y: snapDip(p.pivot.y + y * p.pixelDip, p.dpr) };
}

export interface MarkPlacement {
  /** Top-left of the character's frame, overlay DIP (device-px snapped, `spriteTopLeft`). */
  readonly frameX: number;
  readonly frameY: number;
  /** The anchor in the shown frame, frame px (`shownAnchor`). */
  readonly anchor: FramePoint;
  /** Where the mark's centre px sits from the anchor, art px, authored facing (`FX_MARK_OFFSET_ART`). */
  readonly offset: { readonly x: number; readonly y: number };
  readonly mirrored: boolean;
  /** FX frame size, art px. */
  readonly markW: number;
  readonly markH: number;
  /** DIP per art px of the character (marks are drawn at its scale). */
  readonly pixelDip: number;
  readonly dpr: number;
}

/**
 * Top-left (overlay DIP, device-px snapped) of a mark frame whose centre px (⌊w/2⌋, ⌊h/2⌋) lands on anchor + offset.
 * A mirrored frame mirrors the side offset (a sweat drop stays at the same temple); the mark itself is never flipped
 * (glyphs and the Zzz read the same way round).
 */
export function markTopLeft(p: MarkPlacement): { readonly x: number; readonly y: number } {
  const dx = p.mirrored ? -p.offset.x : p.offset.x;
  const x = p.anchor.x + dx - Math.floor(p.markW / HALF);
  const y = p.anchor.y + p.offset.y - Math.floor(p.markH / HALF);
  return { x: snapDip(p.frameX + x * p.pixelDip, p.dpr), y: snapDip(p.frameY + y * p.pixelDip, p.dpr) };
}

/** One live mark on the stage clock. */
export interface LiveMark {
  readonly mark: string;
  /** As received (main's wall clock; null = no end of its own): a re-listed mark with the same value continues. */
  readonly untilMs: number | null;
  /** Stage clock: when it first appeared (its own frame clock) and when it ends (null = while listed). */
  readonly start: number;
  readonly end: number | null;
}

/**
 * The marks of a new frame-state, from the previous ones: a mark listed again with the same `untilMs` keeps its clock
 * (a re-shown sleeper's Zzz does not restart); a new or re-emitted one starts now; one not listed is gone.
 */
export function receiveMarks(
  previous: readonly LiveMark[],
  incoming: readonly { readonly mark: string; readonly untilMs: number | null }[],
  wallNowMs: number,
  monoNowMs: number,
): LiveMark[] {
  return incoming.map(({ mark, untilMs }) => {
    const kept = previous.find((m) => m.mark === mark && m.untilMs === untilMs);
    if (kept) return kept;
    return {
      mark,
      untilMs,
      start: monoNowMs,
      end: untilMs === null ? null : toStageClock(untilMs, wallNowMs, monoNowMs),
    };
  });
}

export interface MarkStrip {
  readonly frames: number;
  readonly fps: number;
  readonly loop: boolean;
}

export interface MarksPlan {
  /** Marks to draw now, with the frame of each. */
  readonly shown: readonly { readonly mark: string; readonly index: number }[];
  /** Ms until a shown mark changes frame or ends; null = nothing changes. */
  readonly wakeInMs: number | null;
}

/** What the live marks show at `now` (stage clock), each at its own fps capped at `maxFps`. */
export function planMarks(
  live: readonly LiveMark[],
  strips: Readonly<Record<string, MarkStrip>>,
  now: number,
  maxFps: number,
): MarksPlan {
  const shown: { mark: string; index: number }[] = [];
  const delays: number[] = [];
  for (const m of live) {
    if (m.end !== null && now >= m.end) continue;
    const strip = Object.hasOwn(strips, m.mark) ? strips[m.mark] : undefined; // atlas names are data: own keys only
    if (!strip) continue;
    const fps = Math.min(strip.fps, maxFps);
    const elapsed = now - m.start;
    shown.push({ mark: m.mark, index: frameAt(strip, fps, elapsed, 'fwd') });
    const next = nextFrameInMs(strip, fps, elapsed);
    if (next !== null) delays.push(next);
    if (m.end !== null) delays.push(m.end - now);
  }
  return { shown, wakeInMs: delays.length === 0 ? null : Math.min(...delays) };
}
