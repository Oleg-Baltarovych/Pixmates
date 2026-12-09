# 007. Window strategy: stage overlay (A) vs per-character window (B)

- Status: **Accepted** (owner, 2026-11-23: A looked clearly smoother in the side-by-side walk check; budget ≤ 280 MB private approved)
- Date: 2026-11-22 (accepted 2026-11-23)

## Context
SPEC §3.1 left two options open. **A** is one transparent, click-through overlay over the work area. **B** is a small transparent window sized to the sprite, moved by main while the character walks. Spike S1 measured both on the packaged build (`docs/plans/spikes/s1-windows.md`). Spike S3 measured software compositing (`docs/plans/spikes/s3-gpu.md`). The plan's rule picks **A** unless A fails click-through or drag, or its idle CPU is worse than B's by more than 0.5 pp. A tie goes to A, because FX and speech bubbles then need no extra windows.

Measured on the owner's laptop (Ryzen 7730U iGPU, 125 %, 1536×816 DIP work area, one placeholder at 128×128 DIP):

| | CPU idle | CPU walk | Private sum idle | WS sum idle | gpu-process private | Walk p95 (quiet) |
|---|---|---|---|---|---|---|
| A | 0.44 % | 0.84 % | 250 MB | 354 MB | 124 MB | ~17–21 ms |
| B | 0.38 % | 0.61 % | 185 MB | 354 MB | 58 MB | 17.6 ms (rAF driver) |
| A, compat | 0.22 % | **15.9 %** | 184 MB | 447 MB | 57 MB | 18–21 ms |
| B, compat | 0.36 % | 0.64 % | 144 MB | 321 MB | 20 MB | 17.9 ms |

- The idle CPU difference is 0.06 pp, so the rule gives **A**.
- **A costs about 66 MB more private memory**, all of it in the GPU process: the work-area-sized transparent surface. This grows with display resolution.
- None of the RAM levers moved memory beyond noise: `--renderer-process-limit=1`, `--js-flags=--max-old-space-size=64`, the cookie-encryption fuse, warm vs fresh profile.

## Decision
**A — stage overlay on the work area.** It follows the S1 rule, and the owner saw clearly smoother walking than the spike's B. Click-through, drag and transparency were confirmed by the owner on M0 (overlay = A).
- **Memory budget metric (approved):** the idle budget is checked on the **private-bytes sum, avg** over all processes. Working set is reported but not gated: it double-counts shared pages and sits at ~350 MB in every mode.
- **Value (approved): ≤ 280 MB private-bytes sum** at idle with one character. That is measured A 250 MB plus about 30 MB headroom for the M1 rig atlas. SPEC §1 currently says ≤ 200 MB, which A cannot meet.
- Rejected alternative budget: keeping ≤ 200 MB would have forced B (185 MB, 15 MB headroom).
- Compat mode with A must not walk at full-overlay redraw cost (15.9 % CPU). Before M1 walking ships, limit the redraw region or cap the FPS in compat mode, or document the cost.
- Pixi `maxFPS = 60` skips vsyncs on 60 Hz panels (33 ms gaps). M1 result: the ticker runs only during flight and drag with `maxFPS = 60` (idle, walk and sleep use frame timers); an own throttle was not built — follow-up if 33 ms gaps show during drag on a 60 Hz panel.

## Alternatives considered
- **B, per-character window:** less RAM, cheap in compat mode, smoothness equal to A when driven by rAF. Costs:
  - extra windows for FX and bubbles;
  - a renderer→main move message every frame;
  - Windows quirks found in the spike: main-process timers tick at 15.6 ms, so a timer-driven B ran at ~31 ms intervals; `setPosition` at 125 % drifts the window size, so B needs `setBounds` with a fixed size;
  - drag must be rAF-driven too.
  It becomes the decision if the 200 MB budget stands or A fails the checklist.
- **A with a smaller overlay** (only the band around the character): not measured. It would keep one window and cut GPU memory, but it brings back B's moving-window problems.

## Consequences
- SPEC §1 and §3.1 are updated with the approved metric and value. `tools/perf.ts` gates on private bytes with that value.
- CONTEXT gotchas:
  - `getGPUFeatureStatus` does not predict WebGL availability or electron#40515;
  - `capturePage` alpha is not proof of desktop transparency;
  - the A overlay's GPU memory scales with work-area size.
- `--compat-mode` stays a manual switch (M0-10 flag, M5 settings toggle).

## Notes
- 2026-11-30 (M1-29 review): render budget exception for looping emotion marks. In `sleep` the body stays capped at 2 fps (`STAGE_FPS.byAnim`), but a looping mark plays its own strip at its own fps (Zzz 3 fps, still ≤ `STAGE_FPS.max`) on the same frame timer, with no ticker. Measured asleep with the Zzz looping (maid, idle forced ≥ 1 h): 0.32 % CPU, 269.8 MB private, within budget.
- 2026-12-03 (D-46, M2-20): second budget for the **AI-loaded** state (AI worker loaded, chat bubble open, no turn running): CPU < 2 % avg and private-bytes sum avg **≤ 350 MB**, same metric as above. The ≤ 280 MB idle budget still applies without chat (D-41: the worker exits after `AI_UNLOAD_IDLE_MS`, ADR 017). Measured: maid 307.0 MB / 0.43 %, kitsune 306.9–309.7 MB / ≤ 0.79 % (worker ≈ 40.5 MB, bubble renderer ≈ 32 MB). The gpu process dropped to 104–107 MB (139–141 MB idle) for an unknown reason; without that drop the sum is ≈ 345 MB, hence 350. SPEC §1.
- 2026-12-04 (D-48, M2-28): **compat mode** (`--compat-mode`, software rendering) gets its own CPU budget **< 3 %** avg for every compat run (idle, walk, AI loaded, unload); memory budgets unchanged (280 / 350 MB); GPU mode stays < 2 %. Measured compat: idle 2.03 % then 1.22 % / 1.26 % on reruns (1.04 % on 2026-11-30), `--ai-load` 2.36 % then 2.57 % (p95 3.34); GPU mode 0.15–0.63 %. Compat is a fallback, not the default. Gate: `PERF_BUDGET.compatCpuPercent`, `perfBudget(mode)` in `tools/lib/perf-args.ts`. SPEC §1.
- 2026-12-09 (D-53, M4-23): third memory budget for the **dev companion on, after the first MCP call** (the MCP SDK stays loaded in main, ADR 018): private-bytes sum avg **≤ 295 MB**, CPU unchanged (< 2 %, compat < 3 %). Dev companion off, hooks only, or before the first MCP call: 280 MB. Measured (`pnpm perf --dev`, verdict window 120 s from 10 s after the call): maid 288.9 / 274.4 MB, kitsune 281.0 MB, CPU ≤ 0.45 %; dev off 269.8 MB. Main +7…9 MB after the SDK; the gpu process moves ±10 MB between runs. Gate: `PERF_BUDGET.devMemoryMb`. SPEC §1.
