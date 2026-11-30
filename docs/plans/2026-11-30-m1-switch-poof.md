# M1 — switch cover poof (D-33)

Owner decision D-33 (2026-11-30, within M1). Plan row: M1-33b (see «Plan row» at the end;
owner: no lead-in before the cloud, 12 fps). SPEC v1.23 §4.4, §5.2; ART-BIBLE §11.6; ADR 002 (core decides, main interprets). No ADR: the FX atlas gains
a section and the poof timing changes; no window, storage, provider, rig or packaging decision moves.

## Goal
A mid-floor switch hides the swap. Today (`reports/captures/m1-33/switch/maid/07-poof-out-light.png`,
`08-poof-in-dark.png`) the poof is the 7 × 7 head `smoke` mark, 400 + 400 ms, and both characters are fully visible.
New: a **cover** FX (≠ mark) sized to the body box, one cloud of 5 frames running across the commit; the old character
is never drawn after cover frame 1 begins, the new one never before it; the cloud is drawn above both.

## Acceptance criteria
1. **Art (test):** cover `poof` = 5 frames @ 12 fps, frame ≤ 48 × 56 art px (target ≈ 36–44 × 40); frames 1–2
   (0-based) are opaque (alpha 255) over every opaque px of every frame of each built-in pack's base idle, placed by
   `FX_COVER_OFFSET_ART` from the foot pivot (8 packs); frame 3 has holes (transparent px inside its bbox), frame 4 covers
   < 35 % of the body px; palette-only, binary alpha; two builds byte-identical; FX atlas ≤ 512² and `fx.png` ≤ 64 KiB.
2. **Timing (unit, core):** a poof switch emits `Fx{poof, untilMs: t0 + coverMs}` with the old idle at t0, commits at
   t0 + `swapMs`, the new idle `Show` carries `Fx{poof}` with the **same** `untilMs`, `switch_in` ends at t0 + `coverMs`;
   a late commit (now ≥ cover end) arrives at once. Leaving a poof `switch_*` early (drag, fall, hide) ends the cover
   (`Fx{poof, untilMs: now}`). Walk-off switches unchanged (existing tests green).
3. **Content (unit):** `swapMs` lies inside cover frames 1–2 with ≥ `COVER_SWAP_MARGIN_MS` on both sides and
   ≥ `WAKE_MIN_GAP_MS`; `COVER_PLAY` equals the built `covers.poof` frames/fps; fps ≤ `STAGE_FPS.max`.
4. **IPC (contract tests):** `stage:characters.fx.covers` accepted/rejected (size, strip in 512², name clash with a
   mark); `stage:frame-state.fx[].mark` accepts `poof`; type parity `FRAME_FX_MARKS ≡ FxMark`.
5. **Renderer (unit):** `coverTopLeft` placement (pivot-based, never mirrored, device-px snap); the hand-over carries
   live covers to the newcomer so `receiveMarks` keeps the cloud's clock (no restart at the swap); covers draw above
   marks and the body.
6. **On screen (capture):** `--capture-scenario=switch` for all 8: shots at cover frames 0–4 + arrival, light + dark;
   the dev swap log reports the cloud's elapsed ms at adopt for each of the 8 poofs: all inside frames 1–2
   (83–250 ms) with ≥ 20 ms margin. Art-director ≤ 2 rounds, owner sees round 1, owner sign-off.
7. **Perf:** `pnpm perf` maid idle within noise of M1-31 (0.63 % / 270.7 MB; ≤ 280 MB, < 2 %). Idle draws no cover.

## Design
**Timing contract (who decides).** The core alone decides when the swap happens; main relays; the renderer only plays
the cloud on its own clock from receipt and draws whichever actor is on stage.
- `content/stage.ts`: `COVER_PLAY = { frames: 5, fps: 12, coverFrom: 1, coverTo: 3 }` (4th frame-level fact the core
  may use, beside `WALK_TRAVEL`/`TURN_PLAY`/`LAND_PLAY`; pinned to the built atlas by a test like `land-play`).
  12 fps, not the proposed ~14: `planMarks` caps every mark at `STAGE_FPS.max` 12 (83 ms/frame, cloud 417 ms ≈ the
  old 400-ms half).
- `content/behavior.ts`: `SWITCH_POOF = { fx: 'poof', swapMs: 125, coverMs: 417 }` (swap = 1.5 frames, mid cover
  frame 1; cover end = 5 frames, ceil), `COVER_SWAP_MARGIN_MS` 30. Old `outMs`/`inMs` go.
- `core/switch.ts`: poof `switch_out` = `{mode:'poof', to, since, until: since + swapMs, coverUntil}`, effects
  `Show(old idle)` + `Fx{poof, coverUntil}`; at its deadline `commitTo` → `arrive(poof)` = `switch_in{mode:'poof',
  until: coverUntil}` + `Show(new idle)` + `Fx{poof, coverUntil}` (same stamp ⇒ the stage keeps the clock). If `now ≥
  coverUntil` the in-half is due at once. Arrival by poof after a walk-off (new pack without `walk`: impossible for a
  valid manifest, `walk` is required) starts a fresh cloud — accepted.
- `core/behavior/engine.ts`: when the behaviour leaves a poof `switch_*` other than out → in, and `now <
  coverUntil`, emit `Fx{poof, untilMs: now}` (one place covers drag, hide, window-gone fall).
- Main `StageController`: `Fx` with `untilMs ≤ now` now **deletes** that mark (was: ignored); no other change —
  `#fx` already survives `CommitSwitch`, and the commit dispatch pushes `stage:characters` then one frame-state.
- Swap budget: the stage starts the cloud at receipt of the out push and adopts at receipt of the commit push, so the
  swap lands at ≈ 125 ms + main timer lateness (≤ 16 ms) + IPC jitter — inside [83, 250) with ≥ 40 ms early margin.

**FX atlas.** `shared/pack.ts`: `FX_LIMITS.coverMax = {w: 48, h: 56}`, `coversMax: 4`; `fxCoversSchema` = record of
`{frameSize, frames ≤ framesMax, fps, loop, origin}`; `fxManifestSchema.covers` (required, may be `{}`);
`fxStripProblems` checks marks and covers against 512² and refuses a cover name equal to a mark name. Builder: cover
strips packed below the mark rows (atlas ≈ 220 × 200, was 96 × 160); `MAX_FX_SIDE` stays 512.
**Core types.** `FxMark = HeadMark | CoverMark`, `CoverMark = 'poof'`; `FX_MARK_OFFSET_ART` keyed by `HeadMark`, new
`FX_COVER_OFFSET_ART: Record<CoverMark, {x, y}>` = cover centre px from the foot pivot, art px (art step sets it).
`smoke` stays a head mark (no emitter, kept for later use per ART-BIBLE §11.6).
**IPC (no new channel, no preload change):** `stage:characters.fx` + `covers` (same schema as the manifest);
`FRAME_FX_MARKS` + `poof`. Main `loadFxAtlas` checks every cover strip inside the real PNG. Validation stays in main
(`loadFxAtlas`, contract parse on send); the stage reads covers through own-key lookups only.
**Renderer.** `fx-atlas.ts` slices covers with their own frame size; `fx.ts` `coverTopLeft(pivot, offset, size,
pixelDip, dpr)` (pure); `placeMarks` draws covers last in `fxLayer` (above marks; `fxLayer` is above the body);
`hand-over.ts` carries the replaced actor's live covers (`LiveMark`s whose name is a cover) to the newcomer on every
commit, not just a drag. Dev only: the swap log adds `cover <ms> (frame <k>)`.
**Untrusted input:** none new (built-in `resources/fx`, zod-checked in main; imports cannot ship FX). **DB:** none.
**i18n:** none. **Rig / anims / emotions:** none; poof shows the base idle under the cloud.
**Perf:** one extra sprite for 417 ms per poof switch; GPU +≈ 35 KB; idle and sleep unchanged.

## Art brief (`assets-src/fx/cover.ts`, art-director's proposal)
Cloud = authored lobes (disc centres + radii per frame, integer `x² + y² ≤ r²`, no sin/cos), master-palette cool
grey-violet ramp, 3 hue-shifted fill tones lit from top-left, highlight arcs on the upper-left of each lobe, coloured
outline from the ramp's dark end, lighter on the lit side (selective, not one-tone like marks). f0 small burst at chest
height + 3–5 specks; f1–f2 full opaque lobed cloud over the body box, f2 slightly larger (puff); f3 lobes split with
holes; f4 wisps fading (dither only as texture). Own outline pass (not `renderFxFrame`'s one-tone ring).

## Steps (one commit each; check after the dash)
1. **Schemas + types** — `FX_LIMITS` cover bounds, `fxCoversSchema`, manifest + IPC `covers`, `FRAME_FX_MARKS` +
   `poof`, core `CoverMark`; builder emits `covers: {}`. Tests first: `pack`/`ipc` accept/reject, strip-in-512²,
   name clash, type parity. `pnpm check`.
2. **Content** — `COVER_PLAY`, `FX_COVER_OFFSET_ART` (placeholder `{x: 0, y: −20}`), `SWITCH_POOF` new shape,
   `COVER_SWAP_MARGIN_MS`. Test: swap inside frames 1–2 with margins, ≥ `WAKE_MIN_GAP_MS`, fps ≤ cap.
3. **Art** — `assets-src/fx/cover.ts`, builder cover rows + own outline, `pnpm sprites:lock` (lock diff: fx only).
   Tests (`tests/unit/art/fx-cover.test.ts`): criterion 1 incl. the 8-pack idle coverage, `COVER_PLAY` pin.
   `sprites:sheet --fx` gains cover frames over the 8 idles on light + dark → AD round 1 → owner look.
4. **Main** — `loadFxAtlas` cover checks (+ tests: strip outside PNG, oversize); `Fx` past end deletes the mark
   (controller effects test).
5. **Core (test-first)** — `switch.ts` poof timing + engine early-leave clear. Tests in `switch.test.ts` /
   `engine-switch.test.ts`: criterion 2, replay + fuzz unchanged, coverage ≥ 90 %.
6. **Renderer** — cover slicing, `coverTopLeft`, draw order, hand-over carry, dev swap log. Tests `fx.test.ts`,
   `hand-over.test.ts`, `switch-resources.test.ts` (cover sprite freed with the actor; FX textures shared).
7. **Captures** — `--capture-poses` poof shots → cover f0–f4; `--capture-scenario=switch` shots re-timed to cover
   frames; run all 8 → `reports/captures/m1-35/`; read the 8 swap logs (criterion 6). AD round 2 if needed; owner sign-off.
8. **Docs + perf** — RIG.md FX section (covers as built, atlas size), CONTEXT gotcha (FX covers, `Fx` past-end
   clears, `COVER_PLAY`), `.claude/rules/core.md` frame-level facts += `COVER_PLAY` (owner approves the rules edit);
   `pnpm perf` maid (criterion 7).

## Risks
- A stalled main or renderer (GC pause, a busy event loop) that delivers the commit push after cover frame 3 begins
  shows the old character through the frame-3 holes for a moment before the swap. Cosmetic only (no state is wrong:
  the core already committed); the dev swap log reports the cloud's elapsed ms at adopt, so a late swap is visible.

## Out of scope / follow-ups
Cover for a walk-off half (stays a walk) · poof sound (M5) · a lead-in pose before the cloud (owner may ask) ·
reuse of the cover for M3 hide/show or M5 pack import preview · removing `smoke` if still unused after M1b.

## Open questions (owner)
1. Total poof switch becomes ≈ 417 ms (was 800 ms, two 400-ms halves with the swap visible). Keep, or add a short
   lead-in (e.g. old character's `startle`/`wave` ≈ 300 ms before the cloud)? Plan default: no lead-in.
2. 12 fps (83 ms/frame) instead of the proposed ~70 ms: the stage caps marks at 12 fps. OK?
