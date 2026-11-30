// Cursor numbers (SPEC §4.3, plan M1 Content → `core/cursor.ts`, M1-10). Starting values: persona-designer and the
// owner tune them by feel (M1-27/28 on the real stage). Distances around the sprite are in art px (× the sprite's DIP
// per art px, so they scale with the size preset); pointer speed is in DIP/s (a property of the hand, not the sprite).
import type { AnimName, CharacterId } from '../core/types.ts';
import { CURSOR_OVERRIDES } from './characters/index.ts';

/**
 * Pointer samples the core keeps (`CoreState.cursor.trail`, oldest dropped first): 2 s at the 30 Hz near-sampling
 * rate (rules/main.md), enough for one petting window (`PETTING.windowMs`).
 */
export const CURSOR_TRAIL = { samples: 60 } as const;

/**
 * Main's gate on `stage:input` pointer samples (rules/main.md «cursor at 30 Hz», plan M1-22): on average at most `hz`
 * per second per sender, with a burst of `burst` so IPC jitter around an exact 30 Hz sender drops nothing. Samples
 * past the gate are dropped before the core.
 */
export const POINTER_SAMPLES = { hz: 30, burst: 2 } as const;

/**
 * The stage's own throttle on near-cursor `pointer` samples (M1-28), so it sends what main's gate accepts and no
 * sample is wasted: the same rate as `POINTER_SAMPLES` with half a gap of tolerance (`burst` 1.5), so a 40–240 Hz
 * mouse still yields ≈ 30 Hz (a strict 33 ms filter gives 20 Hz from 40 Hz) and IPC delays varying by up to half a gap
 * stays inside main's one-gap tolerance. Samples go out only while the cursor is within `marginArt` art px of a shown
 * character's frame (× DIP per art px, so the zone scales with the size): 48 = one frame width, so from the body
 * centre the zone reaches ≥ 72 art px sideways (≥ `STARTLE.nearArt`), and at S / 100 % (2 DIP per art px) a flick
 * through the centre at the startle speed stays inside 288 DIP = 180 ms, ≥ 5 samples (the core needs two
 * `STARTLE.minSpanMs` apart). Leaving the zone sends one `pointer-leave`.
 */
export const NEAR_SAMPLES = { hz: POINTER_SAMPLES.hz, burst: 1.5, marginArt: 48 } as const;

/**
 * Main's gate on `stage:hit` (security review M1-22): the same rate as pointer samples, per sender. A hit past the
 * gate is not lost: the latest one is delivered when the gate opens again, so a dropped "not over the character"
 * never leaves the stage capturing the mouse.
 */
export const STAGE_HIT = { hz: 30, burst: 2 } as const;

/**
 * Main's gate on the discrete `stage:input` kinds a hand makes on purpose (`click`, `context-menu`, `drag-start`),
 * per sender: 5 per second on average, 10 back to back (fast clicking reaches the `POKE` burst well inside it).
 * `drag-end` and `pointer-leave` are never rate-limited (dropping one could leave a drag or a hover stuck); only an
 * exact repeat of the last input main delivered is dropped, which changes nothing in the core.
 */
export const STAGE_ACTIONS = { hz: 5, burst: 10 } as const;

/**
 * Startle: a sharp pass near the character. Speed = straight-line distance from the newest earlier sample that is
 * `minSpanMs`…`maxSpanMs` old to the new one; it must exceed `speedDipS` and the path between them must come within
 * `nearArt` of the body centre. The span floor keeps bunched IPC samples (1 ms apart) from reading as a flick; the
 * ceiling keeps a pointer that rested and then moved from counting a stale point. 1600 DIP/s ≈ a flick across a
 * 1080p screen in ~1 s; ordinary pointing stays well under it.
 */
export const STARTLE = { speedDipS: 1_600, nearArt: 40, minSpanMs: 50, maxSpanMs: 250 } as const;

/**
 * Petting: circling over the sprite. The signed angle around the body centre, summed over the unbroken run of recent
 * samples inside the sprite frame within `windowMs`, reaches `turns` full turns. Samples closer than `minRadiusArt`
 * to the centre are skipped (their angle is jitter). A step of `throughCentreRad` or more between two samples is a
 * pass through the centre, not a turn, and breaks the run: near a half turn the shorter way round has no reliable
 * sign (0° ↔ 180° strokes would otherwise sum to circles). Geometry, not tuning: kept here so core stays literal-free.
 */
export const PETTING = {
  turns: 1,
  windowMs: 2_000,
  minRadiusArt: 4,
  // 0.9 π: just short of a half turn (π), where the shorter way round flips sign; a 10 % margin for sample jitter.
  throughCentreRad: 0.9 * Math.PI,
} as const;

/** Poke burst: the `burst`-th click within `windowMs` (counting it) makes the poke reaction `worried`. */
export const POKE = { burst: 3, windowMs: 3_000 } as const;

/** Animations each cursor reaction plays. Each built-in persona overrides `poked` with one of the 16 pack anims
 * (`content/characters/<id>.ts`, M1-15); M1-32 adds the vampire's `startle: 'cloak_hide'`. A pack without the
 * character's animation plays the default one, else its base idle (`core/cursor.ts`). */
export interface CursorAnims {
  readonly startle: AnimName;
  readonly petted: AnimName;
  readonly poked: AnimName;
  readonly pokeBurst: AnimName;
}

export const DEFAULT_CURSOR_ANIMS: CursorAnims = {
  startle: 'startle',
  petted: 'petted',
  poked: 'happy',
  pokeBurst: 'worried',
};

/**
 * Per-character cursor anims = the defaults plus the persona's overrides (`content/characters/`, M1-15: the poke anim;
 * M1-32 adds the vampire's `startle: 'cloak_hide'`). A pack without an entry (imported) uses the defaults; the engine
 * reads it with `ownValue` (an id such as `constructor` must not reach `Object.prototype`).
 */
export const CURSOR_ANIMS: Readonly<Partial<Record<CharacterId, CursorAnims>>> = Object.fromEntries(
  Object.entries(CURSOR_OVERRIDES).map(([id, overrides]) => [id, { ...DEFAULT_CURSOR_ANIMS, ...overrides }]),
);
