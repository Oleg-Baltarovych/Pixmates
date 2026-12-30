# Pixmates — Working Context

> Current state only, one terse line per system / milestone / gotcha (≤ 150 lines, `/sync-context`). Update it in the commit that changes structure, systems, commands or decisions.
> Build logs, review trails, perf / eval numbers → the milestone plan's «Results log» in `docs/plans/`; cross-milestone text → `docs/plans/context-archive.md`; older trims → `docs/CONTEXT-HISTORY.md`.
> Last updated: 2026-12-30 (M4B-12 owner session ✅, M4B-13 docs ✅, M4B-08 review ✅). Before: 2026-12-24 (CONTEXT shrunk; logs moved to the plans).

## 1. Status
- M4b is on `main` (PR #25, `034e21e`); release branch `chore/release-0.2.0`. Commands: CLAUDE.md «Commands» (kept in sync with `package.json`). SPEC v1.43, ART-BIBLE v1. MVP for the portfolio = M0 + M-ART + M1 + M2.
- Milestone order (D-63, SPEC §12): M4 ✅ → M-DIST ✅ → **M4b** → M3 (starts with a focus-session prototype, then a 5-day owner trial) → M-MCP → M5 → M6; M1b motion art pass unscheduled.
- Released: **`v0.1.0`** 2026-12-18 (M-DIST, tag on `8e4ee60`; known limitation: no fullscreen hiding until M3). Next: `v0.2.0` = M4b.
- **M4b (now)** — Claude Code one-click plugin (D-54; plan `docs/plans/2026-12-10-m4b.md` rev. 2 approved D-62; ADR 021; owner script `docs/plans/m4b-owner-session.md`):
  - M4B-00…13 ✅; detail in the plan's step table and «Results log».
  - Open: M4B-14 release PR `0.2.0` (version, CHANGELOG, README ready) → `/release-check` → owner tags + publishes (`rules/release.md`) · small UI follow-ups in the plan's «Results log».
- Open follow-ups (not scheduled unless noted):
  - M2-27 live Haiku eval ($/message, cache hit, measured prefix → ADR 017 placeholders) + M2-31 owner session; M4-27 live dev evals — one PR once the owner has a key (D-49).
  - Radial «Поговорити» deferred (D-45): 5 items overlap in ADR 015's 490-DIP menu → architect / owner call.
  - M1 plan § follow-ups: tucked floor-sleep art, «?» on white, owner desktop GIF, owner mouse-move CPU check. Art: costume richness for maid / kitsune / witch (Q-D20-2); `legRim` px unlocked.
  - M-DIST candidates: list at the end of `2026-12-10-m-dist.md` (Windows unit tests in `ci.yml`, drop `elevate.exe` in M6, …).
  - M5: `CHAT_EMOTIONS` per pack before imported packs ship (M2-29 review).
  - Owner rule edits: `.claude/rules/security.md` (`--user-data-dir` wording, list `--perf-dev-ci-repo=`), `.claude/rules/main.md` window lifecycle → ADR 017 wording; M-MCP plan «Rule proposals».
- Roster v1 = 8 (D-18), all signed off (MA-33): `maid`, `kitsune`, `witch`, `goth`, `ronin`, `coder`, `knight`, `vampire`. Art gates: other packs unchanged (lock), ≤ 2 art-director rounds, owner sees round 1, check against the whole lineup.
- Repo: public `github.com/Oleg-Baltarovych/pixmates`; commits from the GitHub noreply address (repo-local `user.email`); LF via `.gitattributes`.

## 2. Repo map (SPEC §11; ✅ = exists)
```
src/
  core/ ✅     pure: behavior/{engine,priorities,throttle}, travel, physics, activities, cursor, sleep, switch, mood, clock, welcome, chat,
               ai/turn, tools/policy, dev/{reactions,notices,ci} → focus (M3)
  content/ ✅  numbers: stage, menu, cursor, chat, ai, providers, lines, dev, characters/<id>
  main/ ✅     index, app/, windows/, ipc/, scheduler/, stage/, menu/, characters/, services/ (hotkeys, tray), storage/ (settings, db, secrets,
               migrations/), sensors/ (koffi, desktop, idle, system), dev/ (captures, scenarios), ai/ (`ai-worker`), ai-host/, chat/
  main/companion/ ✅ (M4, M4b) lifecycle, guard, server (127.0.0.1), hooks-route, hook-signals, mcp-route → mcp-server (lazy chunk), mcp-tools,
               handoffs, notices, exec (only `child_process` user), git-ci, repo-guard, settings-ipc, connection-file (M4b), wire (`startDevCompanion`)
  preload/ ✅  stage, chat, settings, menu, subscribe (contextBridge only)
  renderer/ ✅ stage/ (Pixi), chat/ (React bubble), settings/ (AiSection, MemoryEditor, DevSection, GeneralSection), menu/ (radial), shared/
  shared/ ✅   ipc.ts + ipc-channels.ts, limits, csp, pack, reply, text, tools, hooks, dev-config, claude-code (M4b), markdown, links
  i18n/ ✅     translator.ts, locale.ts, locales/{uk,en}.json (flat keys)
assets-src/ ✅ palettes/, lib/, rig/, characters/<id>/, fx/, icon/, packs.ts, sprites.lock.json → `pnpm sprites` → resources/ + build/icon.ico (generated)
tools/ ✅      build-sprites, build-icon, sprites-*, rig-contrast, perf, eval, release-notes, showcase, check-build, security-audit; lib/
evals/ ✅      cases/*.yaml (incl. `dev-*`), README.md (case format)
tests/ ✅      unit/{core,main,preload,renderer,shared,lint,art,tools,plugin}, fixtures/ (db/vN.sql immutable) → e2e/ (M6)
plugins/pixmates/ ✅ (M4b) plugin.json, hooks, .mcp.json, scripts/{send,mcp-headers}.ps1, README; marketplace `.claude-plugin/marketplace.json`
.github/ ✅    workflows/ci.yml (Windows `build`: plugin tests, 47311 range check, `pnpm dist` + packaged check), workflows/release.yml, scripts/check-packaged.ps1
docs/ ✅       SPEC.md, SPEC-REVIEW.md, CONTEXT.md, CONTEXT-HISTORY.md, AI-WORKFLOW.md, adr/, plans/, art/, design/ (UI-GUIDE), media/ (`pnpm showcase`)
skins-local/   owner's personal packs — git-ignored, agents never write here
.claude/ ✅    agents/, skills/, rules/, hooks/, settings.json
```

## 3. Systems (SPEC §12; plans in `docs/plans/`)
| System | Status | Code · ADR · plan |
|---|---|---|
| M0 scaffold, typed IPC, hardening, CI, `pnpm perf`, spikes S1–S3 | ✅ | `src/main/windows/`, `src/shared/ipc.ts`, `tools/perf.ts` · ADR 007/008 · `2026-11-22-m0-scaffold.md` |
| M-ART palette, rig, 8 characters, FX, pack pipeline | ✅ 2026-11-28 | `assets-src/`, `tools/build-sprites.ts`, `src/main/characters/`, `docs/art/` · ADR 004/009/010/012 · `2026-11-23-m-art.md` |
| M1 living characters (core engine, physics, cursor, sleep, mood DB, tray, radial menu, switch) | ✅ merged 9ffac78 | `src/core/behavior/`, `src/main/{sensors,scheduler,stage,menu,storage}/`, `src/renderer/{stage,menu}/` · ADR 014/015 · `2026-11-28-m1.md` |
| M2 AI chat (worker, providers, tools, memory, budget, bubble, settings AI, evals) | ✅ merged without live checks (D-49) | `src/main/{ai,ai-host,chat}/`, `src/core/{ai,tools}`, `src/renderer/{chat,settings}/`, `tools/eval.ts` · ADR 016/017 · `2026-11-30-m2.md` |
| M4 Dev companion (hooks, MCP server, git/CI + explain, handoff) | ✅ merged (PR #12); M4-27 waits for a key | `src/main/companion/`, `src/core/dev/`, `src/content/dev.ts`, migration 003 · ADR 018/019 · `2026-12-04-m4.md` |
| Language switch uk / en (D-61) | ✅ PR #21, in v0.1.0 | `src/i18n/locale.ts`, `main/app/locale.ts`, `GeneralSection.tsx` · `2026-12-15-language-switch.md` |
| M-DIST NSIS + zip, draft release + provenance, first-run welcome | ✅ `v0.1.0` | `electron-builder.yml`, `release.yml`, `check-packaged.ps1`, `tools/release-notes.ts`, `main/app/first-run.ts` · ADR 020 · `2026-12-10-m-dist.md` |
| M4b Claude Code plugin | ✅ merged (PR #25); M4B-14 release open | `plugins/pixmates/`, `shared/claude-code.ts`, `companion/connection-file.ts`, `tests/unit/plugin/` · ADR 021 · `2026-12-10-m4b.md` |
| M-MCP MCP client + morning brief | ⏳ plan approved D-58 | ADR 013 / 022 · `2026-12-10-m-mcp.md` |
| M3 sensors, quiet mode, reactions, Pomodoro · M5 pack import, full settings · M6 auto-update, autolaunch, e2e, signing if free | ⏳ | SPEC §12 |

## 4. Key decisions
ADRs (`docs/adr/README.md`):
- 001 Electron, Windows 11 only v1, platform code behind interfaces · 002 pure deterministic core, effects interpreted by main · 003 AI SDK 7, `{say, emotion, action?}`, templates first, LLM optional (+ 017 addendum: model instances only, never string ids).
- 004 built-ins from a modular rig, art by code, roster ≤ 8 · 005 original characters only, personal packs in `skins-local/` · 006 dev companion localhost, off by default, token + Origin checks.
- 007 budgets: private-bytes sum avg ≤ 280 MB idle / ≤ 350 MB AI loaded (D-46) / ≤ 295 MB dev after the first MCP call (D-53); CPU < 2 %, compat < 3 % (D-48) · 008 `node:sqlite` behind `storage/db.ts`.
- 009 frame 48 + headroom, anime soft · 010 views `front` + `q34`, left = runtime mirror · 011 adult re-rig superseded by 012 (chibi 48 × 56, stern face, mouth mask).
- 013 MCP client: every server untrusted, tools off / ask / auto, per-call confirmation, taint rule (D-43), M-MCP amendments accepted (D-58) · 022 client in a lazy `mcp-host` utility process inside a Job Object, launch consent in main.
- 014 desktop sensing via own koffi Win32, no titles · 015 radial menu = lazy transparent window `menu` · 016 own Win32 system reader, no `systeminformation` · 017 chat bubble window + lazy `ai-worker` utility process; secrets, DB, clipboard, tools stay in main.
- 018 one `node:http` listener on 127.0.0.1: hooks `/hook/<event>` (empty 204), stateless MCP `/mcp` (lazy chunk), guards Host → Origin → Bearer → type → size → rate · 019 git/CI: user-picked repo, fixed-argv runner `companion/exec.ts`, pure `ciStep`.
- 020 unsigned NSIS per-user + zip; `v*` tag → draft release the owner publishes · 021 plugin `pixmates` in this repo: PowerShell command hooks + MCP `headersHelper` read `%APPDATA%\Pixmates\claude-code.json`; per-start plugin token beside the stored `devToken`, `via` reported; port 47311 preferred; manual config = fallback.

Owner decisions (full text `docs/SPEC-REVIEW.md`; history `docs/plans/context-archive.md`):
- D-1…D-17 base scope: Windows 11 only; Dev companion in v1; one active character, switchable; layer on-top / desktop-only; hotkey `Ctrl+Alt+P`; appId `io.github.oleg-baltarovych.pixmates`; default ≈ 136 DIP, integer physical scale; all art by code. Post-v1 backlog: `golem`, `corsair`, `salamander`, `robot`, `glitch`.
- D-18 roster 8 · D-19 → D-20 adult re-rig dropped, chibi · D-21 coder · D-22 knight · D-23 vampire · D-24 MCP client in v1 + wow scope (explain error, why CI red, handoff, morning brief) · D-25 provider presets + dated cost hints · D-26 UI «Pixel-native» (`docs/design/UI-GUIDE.md`).
- D-27 M1 plan · D-28…D-34 M1 owner calls (D-29 switch walk ≤ 3 s, D-32 rest, D-33 poof) · D-35…D-42 M2 plan.
- D-43 taint: same-server exemption only for closed-world tools · D-44 daily budget 500k · D-45 radial «Поговорити» deferred · D-46 AI-loaded ≤ 350 MB · D-47 empty final reply = provider error · D-48 compat CPU < 3 % · D-49 merge without live checks until a key exists.
- D-50 M4 plan + ADR 018/019 · D-51 CI-red line skips the line gap · D-52 budget floor 53 000, lower stored values clamped up · D-53 dev ≤ 295 MB · D-54 M4b plugin · D-55 order + M-DIST zero-cost distribution · D-56 M-DIST plan · D-57 M4b plan · D-58 M-MCP plan · D-59 CI polls while asleep, fresh-red rule · D-60 hooks snippet 8 events, implied session start · D-61 uk / en switch · D-62 M4b plan rev. 2 · D-63 M3 before M-MCP, focus prototype first.

## 5. Gotchas (live; full history in `docs/plans/context-archive.md`)
**Shell / agent tools on this box**
- `ELECTRON_RUN_AS_NODE=1` is set in VS Code / Claude Code shells: `env -u ELECTRON_RUN_AS_NODE pnpm dev` (packaged builds ignore it).
- Heredocs mangle `\n` and backslashes, Python writes CRLF (pass `newline='\n'`), `python3` is the Store stub (use `python`); the guard hook blocks `<word>.key` and `settings.key…` in Bash: edit with Write / Edit, check bytes after any script.
- Beside a running `pnpm dev` pass `--user-data-dir=<drive-letter absolute temp dir>` (single-instance lock per profile; other forms ignored with a warning); `--perf-*` switches run only on a non-default profile (`isTempProfile`).

**Build / packaging / CI**
- Dev-only code: `devSurfaces(app.isPackaged)`, dynamic `import()` under a literal `import.meta.env.DEV`, every `src/main/dev/*` export in `DEV_MARKERS`, module-level code in `dev/scenarios.ts` stays lazy.
- `check-build`: `out/main` = `index.js`, `ai-worker.js`, `chunks/ai-contract.js`, `chunks/mcp-server.js` only; code shared by both main entries → a named `codeSplitting` group + `MAIN_BUNDLE_FILES`; delete a stale `out/main` when it fails.
- Runtime deps of main / worker = `dependencies`; renderer- or preload-only = `devDependencies` (+ `RENDERER_BUNDLED` for `pnpm security`); a new native module needs its own `asarUnpack` entry.
- The import audit reads `from '…'` in source text: no model-facing string ending in `from '` / `import '`, no i18n key ending in `.from`.
- `ci.yml` tests on Ubuntu (Windows `build` runs only `tests/unit/plugin`); `release.yml` runs `pnpm check` on Windows: no fast-fsync assumptions, batch DB writes in one transaction.
- `check-packaged.ps1`: ASCII only, PS 5.1 + pwsh 7; refuses when Pixmates is installed for the user. electron-builder 26: no top-level `zip:`; NSIS writes `.blockmap` even with `publish: null`.
- Release: an `-rc.N` tag rehearses the same `package.json` version; tags must be on `main`; rerunning `release` on an existing draft fails (delete the draft).

**Electron / IPC / windows**
- Preloads are CJS, expose exactly their role's channels; a new channel = contract + preload function + shape-test `SAMPLE_ARGS`; no function named `send` / `invoke` / `on`. Renderers import only types from `shared/ipc.ts`, values from zod-free `limits.ts` / `ipc-channels.ts`.
- `screen`, `Tray`, `globalShortcut` only after `whenReady`; the tray menu is built on `right-click` (never `setContextMenu`).
- Locale (D-61): main's `t` (`app/locale.ts`) translates at call time; never cache translated text (tray tooltip refreshes on change); pages read the locale from their state.
- Electron 45: `clipboard` and `safeStorage` are async (async API only; secrets writes through one queue; logs never hold keys, tokens, blobs or error messages).
- No app menu with zoom roles and no `zoom-changed` handler (breaks `chat:notice-size`). `executeJavaScript` is banned in main: dev captures use the DevTools protocol.
- Keyboard-driven captures (`--capture-settings` `dev-*`, `--capture-chat` `handoff-tainted-error`) break silently when a tabbable is added before the target: look at the shot.
- `--force-device-scale-factor` after `pnpm dev --` has no effect (dev box is 125 %); page captures scale by `zoomToScale`. Never screenshot the whole desktop.

**Core / behaviour**
- Main schedules `EngineStep.wakeAt`, never `state.wakeAt`; ≤ 1 `Show` per step; core coordinates = overlay DIP (work-area origin); builders in `tests/fixtures/core-state.ts`.
- Every «since the last X» check goes through `runsAt` (a future stamp = expired); read mood only via `moodAt` / `bandOf`; never re-date mood without a gain.
- Walks store `steps` / `stepDip` (never re-derive from distance ÷ time); during a fall every world change goes through `replanFlight`.
- Switch timeout lives only in `EngineStep.wakeAt`; `commitSwitchNow` returns no `Show` (the caller replaces the behaviour); a poof is cut only in `coverCut`.
- CI: `ciStep` is the only source of `ci` signals and owns green-after-red; never mint `WatchedRunId` outside `ci.ts`; schedule only from `pollInMs`; `gh run list --limit 1` blind spots are accepted (M4 plan § M4-05).
- Dev reactions record facts even when the reaction drops; hook `session_id` → slots in a `Map` only (`__proto__` is a valid id).

**Stage / renderer**
- Stage clock: wall stamps converted once at receipt (`toStageClock`), animation on `performance.now()`, frames from elapsed time. Every drag ends exactly once (`stepDrag`).
- FX marks keep ≥ 1 transparent art px from every built-in on every frame; the `fx` anchor stays on the head top; a new `app://` host joins `RESERVED_PACK_IDS` first.
- React tests: `// @vitest-environment jsdom` per file, CSS Modules are undefined → query by role / label; busy buttons use `aria-disabled`, never `disabled` while focusable; settings `.body` stays `position: relative`.
- `parseMarkdown` cuts to `MD_INPUT_MAX` itself (never render / copy-index another view); i18next `skipOnVariables` stays true.

**AI**
- Untrusted text reaches a prompt only through `dataBlock`; mask secrets after `normalizeUntrusted`; fold strings before `JSON.stringify`, fit by dropping whole rows; worst cases use block cap + `DATA_BLOCK_RESERVE` + `PROMPT_FRAME_RESERVE`.
- AI SDK 7: system text as `instructions`, model instances only, always pass `onError`, `install-guard.ts` first in the worker entry, never send `temperature` / `top_p` / `top_k`. Read `node_modules/ai/docs` before AI code.
- `pnpm eval` runs `src/main` on plain Node: the chat / worker import graph stays Electron-free and bundler-free (JSON imports `with { type: 'json' }`); keep worker imports off persona modules; mock tool-call ids unique per turn.

**Dev companion / plugin**
- Server tests on Windows: a rejection can read as a reset → assert the server log line. Unit tests never bind 47311 (inject `preferredPort`). Repo-guard junctions never target the temp root.
- MCP SDK 2.4: tool errors are `isError` results; 2025-era clients get SSE even in JSON mode; never import main modules at runtime from `mcp-server.ts`; `__proto__` is refused on the raw body.
- Wire text cleaners: `cleanedText(clean, max)` behind a raw cap, linear only (no end-anchored regex after a run).
- `child_process` only in `companion/exec.ts` (M-MCP adds `mcp-host/launch.ts`, ADR 022); env allow-list ⇒ `GH_TOKEN` / proxies never reach `gh`; git < 2.42 refused.
- Plugin scripts: the `# >>> connection file v1` block is byte-identical in both, numbers copied from `content/dev.ts` (tests); PS 5.1 pitfalls `$PID` / `$Event` / `$input`, `\z` not `$`, `[regex]::Match`; cmd.exe expands `%NAME%` in the helper path; test on `pnpm dist:dir` / the installer (scripts trust only a live `Pixmates` process).
- Leftover manual Claude Code config: an MCP entry with the same URL hides the plugin's; http hooks on an old port fail in every session (look in each project's `.claude/settings.local.json` too).

**Storage / native / art**
- SQLite only in `storage/db.ts`, `DB_VERSION` 3; a migration = `migrations/NNN-*.ts` + new fixture `tests/fixtures/db/vN.sql` (fixtures immutable). Settings file version 5 (v4 `welcomed`, v5 `locale`).
- koffi only via `sensors/koffi.ts` `loadKoffi()` (`koffi.config` nowhere else); never `koffi.unregister` the WinEvent callback.
- Packs: intended change → `pnpm sprites:lock` + `pnpm showcase`, commit both; tests never read `resources/` (build packs in-test via `tests/fixtures/builtin-packs.ts`); `assets-src/` is integer / seeded math only. Rig rules: `docs/art/RIG.md`.
- Tooling: `.claude/hooks/guard-paths.mjs` also checks Grep / Glob (`path`, Grep `glob`, Glob `pattern`; not a Grep content regex) and matches `<word>.key` in Bash as a key file (keep `x.key` out of inline shell scripts). CI pins Node via `.node-version` and runs `pnpm test:coverage` (core thresholds fail the job).
- Perf: gpu-process private swings 87…142 MB between launches (repeat before trusting a drop); report name = UTC date (same-day rerun overwrites); `--skip-build` reuses a possibly stale `release/win-unpacked`.

## 6. SPEC section index (`docs/SPEC.md`)
§0 principles · §1 goals/non-goals, budgets · §2 stack · §3 architecture (3.1 windows, 3.2 IPC, 3.3 render budget) · §4 behavior (4.1 state machine + priorities + anti-spam, 4.2 physics/surfaces, 4.3 activities + cursor, 4.4 character switch, 4.5 mood) ·
§5 characters (5.1 pack format, 5.2 rig, 5.3 roster) · §6 AI (6.1 UX, 6.2 text + body, 6.3 providers, 6.4 built-in tools, 6.5 prompt/memory/security, 6.7 evals, 6.8 MCP client) · §7 Dev companion · §8 non-AI features · §9 settings · §10 privacy & security · §11 structure · §12 milestones · §13 risks · §14 v1 acceptance.
