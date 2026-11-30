# 014. Desktop window sensing: own Win32 calls over koffi FFI, not `get-windows`

- Status: Accepted (owner, 2026-11-28); spike S4 (M1-02, 2026-11-28) passed → mode (a) event hook; **Implemented** in M1 (M1-20, wired M1-22; see Result)
- Date: 2026-11-28 (result 2026-11-30)

## Context
M1 lets the character stand and walk on the top edges of other apps' windows and fall when a window moves or closes
(SPEC §4.2). Main needs, for the stage display: the visible top-level windows, front to back, with their **visible**
bounds, refreshed fast enough that the character does not float after its window moves. Electron has no API that lists
other apps' windows or their bounds (`desktopCapturer` gives thumbnails, not rects). SPEC §2/§4.2 name `get-windows`.
Reading its Windows source (`Sources/windows/main.cc`, v10.0.0, 2026-11-28):
- install script `node-pre-gyp install --fallback-to-build` downloads a binary from GitHub Releases at install time
  (needs an `allowBuilds` entry; falls back to node-gyp);
- `openWindows()` is synchronous and per window opens the process, reads its image path and **file version info**,
  working set and the **title** (we must not read titles by default, SPEC §9/§10);
- bounds come from `GetWindowRect` (includes the invisible ~7 px resize borders on Windows 10/11), not
  `DWMWA_EXTENDED_FRAME_BOUNDS`;
- per-call heap leaks (`new WCHAR[]` for the title, `new OwnerWindowInfo`) — unacceptable at a 1 Hz poll.

## Decision
A small Win32 binding in `src/main/sensors/desktop.win32.ts` over **koffi** (FFI; prebuilt Node-API binary from the
script-free platform package `@koromix/koffi-win32-x64`; koffi's own `install` script, which only test-loads that binary
or else builds from source with CMake, is denied in `allowBuilds`), behind the `DesktopSensor` interface (`sensors/desktop.ts`, ADR 001).
- Calls: `EnumWindows` (z-order, front to back), `IsWindowVisible`, `IsIconic`, `GetWindowLongPtrW` (style and
  extended style; rule in § M1-20 review), `GetAncestor`, `DwmGetWindowAttribute` (`DWMWA_CLOAKED`, `DWMWA_EXTENDED_FRAME_BOUNDS`),
  `GetClassNameW` only to drop shell windows (`Progman`, `WorkerW`, `Shell_TrayWnd`). **No title, no process access.**
- Physical px → DIP with `screen.screenToDipRect(null, rect)` (Windows-only Electron API). Our own windows are dropped
  by HWND (`getNativeWindowHandle`). HWNDs never leave main; core sees opaque ids.
- Change detection, decided by S4: (a) `SetWinEventHook(WINEVENT_OUTOFCONTEXT)` for `EVENT_OBJECT_LOCATIONCHANGE`
  (filtered to `OBJID_WINDOW` of top-level windows), `EVENT_OBJECT_DESTROY/HIDE`, `EVENT_SYSTEM_MOVESIZESTART/END`,
  `EVENT_SYSTEM_MINIMIZESTART`, delivered through the Electron main-thread message loop; plus a slow list refresh; or
  (b) polling only: every `DESKTOP_POLL_MS.onWindow` while the character is on a window, `.onFloor` otherwise, none in
  `sleep`/`hidden`/desktop-only layer.
- S4 rule: (a) if it works in the packaged build and costs < 0.1 pp CPU while typing/scrolling in another app,
  else (b). Either way: one enumeration < 2 ms with 40 windows, Δ private bytes < 5 MB, `pnpm perf` in budget.

## Alternatives considered
- `get-windows` — leaks, reads titles and process info we must not collect, install-time download, frame-inclusive
  bounds. Kept only as the source for active-app name in M3 if still needed (or replaced by the same binding).
- Own N-API addon (C++) — node-gyp toolchain in CI, Electron ABI care, a native binary to audit; more code than FFI.
- PowerShell / `child_process` — forbidden (rules/security.md), seconds of latency.
- Electron only — no such API.

## Consequences
- Positive: exactly the data we need, no titles, DWM-visible bounds, event-driven falls, no install script runs.
- Negative / trade-offs: new native dependency (koffi; `asarUnpack` check for `koffi.node`, supply-chain review);
  FFI typing is hand-written; Windows-only code path (fine for v1, ADR 001).
- Follow-ups: SPEC §2 data row and §4.2 `DesktopSensor` text (get-windows → own binding); CONTEXT gotcha; security
  review of the binding; re-check on each Electron major.

## Spike S4 result (M1-02, 2026-11-28)
koffi 3.3.8, packaged build (fuses on, asar, `koffi.node` unpacked), `pnpm perf` 30 s + 120 s on AC. Numbers and the
method are in `docs/plans/2026-11-28-m1.md` § M1-02 result.
- Packaged: koffi loads and the out-of-context WinEvent hook delivers on Electron's main message loop. ✅
- One enumeration: median 0.25 ms (tight) / 0.7–0.8 ms (1 Hz), p95 ≤ 1.8 ms with 175 handles. The full probe on
  every handle is 11 µs, so 40 windows ≈ 0.45 ms. **< 2 ms ✅**
- Typing in another app (36 WinEvents/s): main process +0.03 pp vs polling, +0.07 pp vs its idle; the whole-tree
  difference is within noise. **< 0.1 pp ✅**
- Δ private: +4.4–6.7 MB browser with koffi's default sync blocks (1 MiB stack + 2 MiB heap), so poll failed. With
  `koffi.config({ sync_stack_size: 256 KiB, sync_heap_size: 64 KiB })` it is ≈ +2–3 MB. **< 5 MB ✅** with that
  config, which is required.
- `pnpm perf` within budget in every run.

**Decision: (a) WinEvent hook + slow refresh**, koffi sync blocks reduced. Open for M1-20: the cursor-motion event
load (not measured, `OBJID_CURSOR`) needs a perf spot check; option: hook `EVENT_OBJECT_LOCATIONCHANGE` per pid of
the window under the character.

**Security review (M1-02):** the unpacked `koffi.node` sits outside asar integrity validation. M1-20 narrows
`asarUnpack` to that one file (koffi's resolver needs only the package's `package.json` + `index.js`, which stay in
app.asar; `koffi.lib` is not loaded at runtime), loads `user32.dll` / `dwmapi.dll` by absolute System32 path, and
keeps the WinEvent callback registered until exit. Authenticode signing of the release (exe + `koffi.node`) is
planned for M6 packaging. Details: plan § M1-02 result, security carry-overs.

## Implementation (M1-20, 2026-11-29)
`sensors/desktop.ts` (`DesktopSensor` + the `DesktopBinding` interface, one Win32 call per probe; tested with a fake
binding) and `sensors/desktop.win32.ts` (koffi). Decisions made here, within the ADR:
- Hook ranges: foreground, move/size start–end, minimize start–end, object destroy/show/hide, **cloaked/uncloaked**
  (virtual-desktop switches), and location change **only while `fast`** (§ M1-20 review). Only `OBJID_WINDOW`/`CHILDID_SELF` events of a listed window or a
  visible top-level window count. The first one schedules a single re-list `coalesceMs` later; the events that follow ride along.
  While a window is dragged, it is re-listed every `coalesceMs` (a trailing debounce would wait for the drag to end).
- Cadence (`content/desktop.ts` `DESKTOP_SENSING`): `fast` coalesce 100 ms + safety refresh 1 s; `slow` coalesce
  1 s (≤ 1 Hz on the floor, SPEC §4.2) + refresh 10 s; `off` = unhooked, no timers. Off → on sends a snapshot in the
  next timer turn, even unchanged (a waking core waits for it); otherwise only changes are sent.
- px → DIP: `screen.screenToDipRect(null, rect)`, then overlay DIP, **edges rounded to whole DIP** at this boundary,
  windows wholly outside the work area dropped, the rest clipped to the work area ± 1 DIP, ≤ 64 front-most. No titles.
- Ids `w<n>`, per HWND while sensing is on; a destroyed or vanished handle loses its id (HWND reuse gets a new id);
  across off → on see § M1-20 review.
- Packaging: `asar.smartUnpack: false` (it unpacked the whole platform package), `asarUnpack` = `koffi.node` only;
  koffi's C sources, headers, docs, build script and `koffi.lib` are excluded from app.asar. A koffi load failure
  degrades sensing to no windows (one warning), never a crash: koffi is required lazily.
  koffi's loader also probes fallback paths for `koffi.node` before giving up: `resources\koffi\<triplet>\`,
  `resources\koffi\build\<triplet>\`, `resources\node_modules\koffi\build\<triplet>\` (after the platform package
  in `app.asar.unpacked`, which ships and wins). M6 signing: none of these may exist in the release; sign and verify
  only the platform-package `koffi.node`.
- Perf spot run (packaged, sensor `fast` through an uncommitted probe, idle desktop): CPU 0.47 / 0.24 % vs off
  0.31 / 0.35 %, private avg +≈ 3.5 MB (inside the gpu-plateau noise), in budget. Cursor-motion events
  (`OBJID_CURSOR`) are still unmeasured (no mouse moved during the runs); the per-pid hook stays an option for M1-22.

## M1-20 review (2026-11-29)
Code + security review fixes; tests in `tests/unit/main/desktop-{sensor,win32}.test.ts`.
- **Style rule** (sensor, from `style`/`exStyle` probes): drop `WS_CHILD`; drop `WS_EX_TOOLWINDOW` unless
  `WS_EX_APPWINDOW` is set (the app put it on the taskbar); drop click-through overlays `WS_EX_LAYERED |
  WS_EX_TRANSPARENT` (input passes through them; usually invisible HUDs or dimmers, and a full-screen one would hide
  every edge). Kept: `WS_EX_NOACTIVATE` topmost windows (on-screen keyboard, picture in picture: they visibly cover what
  is under them) and **owned windows** (dialogs): a visible owned non-tool window covers edges like any other, so the
  owner check is gone; transient owned popups are tool windows or click-through and still drop.
- **Location changes only while `fast`.** Measured in a scratch Electron main process with the real binding (another
  process moved a small window 1 px at ≈ 37 Hz, cursor untouched; 20–30 s windows): `fast` hooks 37.5 ev/s → main CPU
  0.42 / 0.42 / 0.94 % vs 0.05–0.26 % idle, i.e. ≈ 40–230 µs per delivered event (main-loop wake + koffi trampoline;
  the JS listener itself ≈ 5 µs); the same load with the `slow` hooks: 0 events, 0–0.05 %. Cursor motion
  (`OBJID_CURSOR`) delivers the same callback per move, so at 60–125 moves/s it would add ≈ 0.3–3 % while the mouse
  moves; not generated here (it would move the owner's cursor) → M1-33 owner check, per-pid hook as the fallback
  (M1-22). In `slow` (floor) user moves/resizes still arrive as move/size start–end, show/hide/minimize/cloak/foreground
  as before; programmatic moves, snaps and maximise without a foreground change wait for the 10 s refresh
  (**slow staleness ≤ `DESKTOP_SENSING.slow.refreshMs`**). Correctness holds because nothing on the floor reads window
  tops until it leaves the floor, and every way off it (drag, fling) is `fast`: slow → fast re-lists within the fast
  coalesce (100 ms), pulling in a pending slow-coalesced list.
- **Ids across off → on:** no destroy events arrive while off, so the wake's first list keeps an id only for a handle
  whose snapped rect is unchanged (the sleeper on an unchanged window stays put); any other handle gets a fresh id
  (a reused or moved window → the core re-homes or falls). Ids are never re-used (`w<n>` keeps counting).
- **DLL loading (m-1):** `kernel32.dll` by bare name (a KnownDLL, never searched), `GetSystemDirectoryW`, then
  `user32.dll`/`dwmapi.dll` by absolute path in that directory; the directory must be a plain `X:\dir` path in normal
  form (no UNC, `\\?\`, `\\.\`, drive-relative, dot segments, odd separators), else sensing degrades. Nothing from the
  environment.
- **Robustness:** per-window try/catch (a throwing probe or `toDip` skips that window, one warning); px bounds outside
  ±`PX_COORD_MAX` (2^20) are dropped before `toDip`; an enumeration failure on a wake sends `[]` once; a throwing
  `onWindows` is warned once and the snapshot is not committed (re-sent next list); hook failures and partially
  installed ranges warn once per run; `dispose` marks disposed first and swallows an unhook throw; the native
  callbacks never throw (`enumCb` returns true, the WinEvent callback routes by hook handle inside try/catch);
  `hwndOf` reads a signed 8-byte handle, anything else → undefined.
- **DIP:** the sensor applies no scale of its own (`toDip` per rect, tested with two displays of different scale). A
  window straddling two displays of different scale gets the one scale `screenToDipRect` picks (the display holding
  most of it), so its far part can be off by the scale ratio; accepted (rare; the overlay is one display).
- **Maximised windows:** sent as they are (top at the work-area top); core `visibleTops` never makes a top inside the
  sprite headroom (`SPRITE_FRAME_HEIGHT_ART` art px) a ledge, so no sensor filter is needed (SPEC §4.2, M1-06).

## Result (M1 close, 2026-11-30)
Built as decided: WinEvent hook + slow refresh, no titles, no process access, `get-windows` never added. SPEC §2 and
§4.2 describe it (v1.24). Measured (plan `docs/plans/2026-11-28-m1.md`, § M1-02 result, rows M1-20, M1-22, M1-34):
- Enumeration p95 ≤ 1.8 ms (175 handles); typing in another app +0.03 pp main CPU vs polling.
- M1-20 spot run, packaged, sensor `fast`: CPU 0.47 / 0.24 % vs off 0.31 / 0.35 %, private ≈ +3.5 MB (inside the
  gpu-plateau noise). Location events only while `fast`: ≈ 40–230 µs per delivered event (+0.2–0.7 pp at 37 ev/s
  from another process); 0 events in `slow`.
- M1-22 (sensor + SQLite + core wired): maid 0.32 % CPU / 269.2 MB; browser process +≈ 9–10 MB vs M1-00 (SQLite,
  koffi, conf/ajv).
- M1-34, `pnpm perf` ×8 with the sensor live: CPU avg 0.25–0.54 %, private avg 266.4–275.8 MB (high gpu plateau),
  within the ADR 007 budget; headroom 4–14 MB.
- **Open:** the `OBJID_CURSOR` load while the mouse moves over a character standing on a window (`fast`) is still
  unmeasured (estimate +0.3–3 pp while the mouse moves); owner check carried over from M1-33. Fallback if too high:
  hook `EVENT_OBJECT_LOCATIONCHANGE` per pid of the window under the character (not built).
