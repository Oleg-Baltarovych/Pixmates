# Pixmates

Windows desktop companions: original pixel-art characters live on top of windows, walk the taskbar and window edges, react to the cursor, system state and Claude Code activity, help with focus, and talk in character through an LLM. Solo developer, portfolio-grade.
Source of truth: `docs/SPEC.md` (Ukrainian) + `docs/adr/`. Review history and owner decisions: `docs/SPEC-REVIEW.md`. Read only the section you need.

## Orientation (read this before exploring)
1. `docs/CONTEXT.md` — status, repo map, system status, decisions, gotchas, SPEC section index. Read it first; it replaces broad exploration.
2. Need a spec detail? Pick the section from the index in `docs/CONTEXT.md` §6, then `grep -n "^##" docs/SPEC.md` and read only that range.
3. Area rules load automatically from `.claude/rules/` when you touch matching files. Do not duplicate them here.
4. At the end of every task that changes structure, systems, commands or decisions — update `docs/CONTEXT.md` (keep it terse).

## Stack (fixed by SPEC §2; verify current versions at scaffold, never from memory)
pnpm · Electron 45 + electron-vite · TypeScript strict (`noUncheckedIndexedAccess`) · React 19 + CSS Modules (chat, settings) · PixiJS 8 (stage) ·
pure behavior core in `src/core` · Zustand (renderer view state) · zod (IPC, manifests, events, tools) · Vercel AI SDK 7 (Anthropic / OpenAI-compatible / Ollama) ·
`@modelcontextprotocol/server` · electron-store + SQLite · i18next (uk, en) · electron-builder (NSIS) · Vitest · Playwright `_electron` · ESLint + Prettier. Windows 11 only in v1.

## Commands
> Keep in sync with `package.json` (`/sync-context`). Planned (not wired yet): `pnpm e2e` (M6).
- `pnpm dev` — `pnpm sprites` then `electron-vite dev --` (app flags after `pnpm dev --`; quote comma lists in PowerShell) (HMR for renderers, main restarts); dev-only switches `--dev-windows`, `--capture-stage` (+ `--capture-poses`, `--dev-switches=<1..16>`), `--capture-menu=<dir>`, `--capture-chat=<dir>` (bubble states incl. notices + first-run `notice-welcome`, light + dark × 100 / 125 %, then quits; beside a running dev instance add `--user-data-dir=<abs dir>`), `--capture-settings=<dir>` (settings page states over fake stores incl. `general`, light + dark, then quits), `--capture-locale=<uk|en>` (the chat / settings / menu captures in that language, in memory only; default = the app's locale; a bad value exits 2), `--capture-scenario=<walk|sit|fling|sleep|switch|chat|dev>` (with `--capture-stage=<root>`: all 8 on the real core, then quits; `chat` = one mock turn's body, no worker or key; `dev` = hook + CI reactions via `devEvent` and their notice bubbles, no socket / git / gh / token), `--art-lineup=<ids>` (≤ 4 built-ins side by side), `--dev-handoff-seed` (each chat open adds one sample handoff draft through the real draft store, no AI; needs the MCP server on). App flag `--compat-mode` (any build) = software rendering for GPUs that show black instead of transparency
- `pnpm check` — typecheck → test → lint → format:check, stops at the first failure; must be green before reporting a task done (typecheck = 6 TS projects: core, main, preload, renderer, tools, tests)
- `pnpm test:coverage` — Vitest + v8 coverage (core ≥ 90%)
- `pnpm format` — Prettier write
- `pnpm build` — electron-vite production build into `out/` (pages served from `app://renderer/...`), then `tools/check-build.ts` fails if dev-only code reached `out/main`
- `pnpm dist` — build + `electron-builder --win nsis zip` (never publishes) → `release/Pixmates-Setup-<v>.exe` (+ `.blockmap`) + `release/Pixmates-<v>-win-x64.zip` (unsigned, ADR 020). Packaged check = a separate step after it (CI and `release.yml` run it; locally by hand): `powershell -File .github/scripts/check-packaged.ps1` (sizes ≤ 131 / 166 MB, layout + `app.asar` hash on win-unpacked / zip / install, fuse probe, 25 s smoke on a spaces + Cyrillic temp profile, silent per-user install + quiet uninstall; refuses if Pixmates is already installed for the user; ≈ 1.5 min)
- `pnpm dist:dir` — build + `electron-builder --dir` (unpacked app with fuses in `release/win-unpacked/`, no installer, no publish)
- `pnpm perf [-- --character=<id>] [--skip-build] [--compat-mode] [--walk] [--ai-load | --ai-unload | --dev [--ci-repo=<path>]]` — `--dev` = app `--perf-dev-companion` (own loopback listener, per-run token; one hook burst at 60 s, one MCP call that loads the SDK at 120 s; verdict window from 10 s after the call; per-phase private table listening / after burst / after MCP; `--warmup` under the burst), `--ci-repo=` also picks that repo folder and turns the real watcher on (needs `gh` login; report `-dev` / `-dev-ci`), `--compat-mode` = software rendering, `--walk` = app `--perf-walk` (keeps the character walking), `--ai-load` = app `--perf-ai-load` (chat bubble open + AI worker loaded, no network; cold start ×5 median in the report), `--ai-unload` = app `--perf-ai-unload` (unload check: bubble shown 90 s with the chat's own worker, closed, waits for the window destroy + `AI_UNLOAD_IDLE_MS` unload, then measures, ≈ 16 min; per-phase private table; `--warmup` must stay under the show; both AI switches need the temp profile), report name gets `-compat`/`-walk`/`-ai`/`-unload`; builds `dist:dir`, launches the packaged app with a temp profile, samples all processes 30 s warm-up + 120 s → `reports/perf/<date>-<character>.md` (unknown or space-separated flags exit 2); verdict: CPU < 2 % (< 3 % with `--compat-mode`, D-48) and private-bytes sum avg ≤ 280 MB idle / ≤ 350 MB `--ai-load` / ≤ 295 MB `--dev` (ADR 007, SPEC §1, D-46, D-53; `perfBudget` in `tools/lib/perf-args.ts`). Run plugged in, with no `pnpm dev` instance open
- `pnpm eval [-- --provider=mock|haiku|ollama] [--case=<glob>] [--character=<id>] [--live] [--model=<id>] [--base-url=<url>] [--structured=native|tag] [--no-cache] [--max-cost=<usd>]` — `evals/cases/*.yaml` through the real chat pipeline (main turn planning + prompt, worker turn runner, tool host, call guard); `mock` (default, CI) plays each case's script offline; `haiku` / `ollama` are live and refuse without `--live` (owner approval; Haiku key from `$PIXMATES_EVAL_ANTHROPIC_KEY`, `.env.example`; `--no-cache` haiku only, `--structured` ollama only; live runs stop after the case that passes `--max-cost`, default $0.05, and skip mock-only cases) → `reports/evals/<date>-<provider>[-<filter>].md` + `.json` (tokens, cost, $/turn, per-step usage; same name same day = overwritten); exit 1 on a failed / invalid case, no match or the spend cap, 2 on a usage error. Case format: `evals/README.md`
- `pnpm sprites:lock` — rewrite the committed sprite fingerprint `assets-src/sprites.lock.json` after an intended pack change (`pnpm test` fails when a pack drifts from it)
- `pnpm sprites:compare <id> [--base <git-ref>] [--frames anim[:frame],…]` — before/after review sheets of one pack (base default HEAD, built from a temp git export; working tree untouched) → `reports/sprites/<id>-compare-x1|x4|x10.png`, rows old/new on white then dark
- `pnpm showcase` — `pnpm sprites`, then the README media from the packs (atlases must match the lock) → `docs/media/` (`cast.png`, `cast-dark.png` ×4, `cast.gif` ×2, `<id>.gif` ×4: idle → walk → happy, `<id>-walk.gif` ×4: turn → walk → mirrored walk back at the true travel speed; own GIF encoder `tools/lib/gif.ts`, deterministic). Rerun and commit after an intended pack change
- `pnpm security` — `tools/security-audit.ts`: `pnpm audit --json` + `pnpm ls --depth Infinity --json`, fails on high/critical advisories that ship — reachable from `dependencies`, the renderer-bundled packages (pixi.js, react, react-dom, zustand, fonts) or `electron`, by audit path or by module@version in the shipped tree

## Non-negotiable rules
- If a task conflicts with the SPEC — stop and ask. Behaviour/architecture changes go into `docs/SPEC.md` + an ADR (`/adr`).
- Stay inside the task scope and the current milestone (SPEC §12). No new dependency without stating why (in the commit/PR body).
- `src/core/` is pure, deterministic TypeScript: no Electron, Node built-ins, DOM, Pixi, React, sensor or AI packages; no `Date.now()`, `Math.random()`, timers. Time comes in as `now`, randomness from the seeded RNG.
- Behaviour numbers (thresholds, cooldowns, weights, durations) live in `src/content/`. No magic numbers in logic.
- Renderers draw and send input; they never decide behaviour. Every IPC message is a zod contract in `src/shared/ipc.ts`, validated in main.
- Electron hardening is fixed: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`, strict CSP, no navigation / `window.open` / `webview`, `shell.openExternal` only for allow-listed https.
- AI tools: built-in tools are read-only or in-app actions — no shell, no process kill, no file writes. Tools from user-connected MCP servers (ADR 013) are untrusted: off until the user enables each one; a tool runs without confirmation only if the user set it to `auto` and the server marks it read-only; every other call needs a per-call confirmation in the UI showing server, tool and exact arguments. Nothing is auto-approved by default. System data, window titles, clipboard, hook payloads, imported packs and MCP tool descriptions/results are untrusted text: they go into prompts only as delimited data with length limits.
- Local servers (hooks endpoint, MCP) bind to `127.0.0.1` only, with token auth and `Origin`/`Host` checks.
- Only original characters in the repo and builds (ADR 005). Never create or edit art, lines or personas of protected characters; never write to `skins-local/`.
- All user-facing text via i18n keys (`uk` default, `en` second). No string concatenation for plurals.
- No `any`, `@ts-ignore`, `as unknown as`, or non-null `!` without a one-line justification comment.
- Never read or edit `.env*` (except `.env.example`), certificates (`*.pfx`, `*.p12`, `*.p8`, `*.cer`), or API keys. Never edit `resources/characters/` (generated) or committed DB fixtures.

## Engineering principles
- Core logic: write the failing test first and see it fail for the expected reason. Skip test-first for wiring, Pixi scene composition, styling.
- Tests assert observable behaviour through public APIs. A test that would pass if every function returned nothing is deleted.
- Make illegal states unrepresentable (discriminated unions for behaviour states, effects, IPC messages, AI responses).
- Smallest change that solves the problem; prefer deleting to adding; redesign instead of bolting on.
- Bugs: reproduce with a test, fix the cause. A guard that only hides the crash is not a fix.
- Visual work is verified by looking at it (stage screenshots over light + dark wallpapers); performance by `pnpm perf`; LLM behaviour by `pnpm eval` — not by reading code.

## Git
- Branches `feat/*`, `fix/*`, `art/*`, `chore/*` from `main`; Conventional Commits; one logical change per commit/PR, referencing the milestone task ID / SPEC section.
- Never commit, push, force-push, or delete files/branches without the user's explicit approval in this session.

## Team & workflow (details: `docs/AI-WORKFLOW.md`)
- `architect` designs (plans in `docs/plans/`, ADRs, SPEC/CONTEXT) — never code. `lead-developer` implements approved plans.
- `test-writer` writes tests. `persona-designer` owns `src/content/` (characters, lines, reactions) and `evals/`. Read-only reviewers: `code-reviewer`, `electron-security-reviewer`, `ai-reviewer`, `ui-reviewer`, `art-director`. `qa-lead` gives final acceptance.
- Flow commands: `/feature` (plan → approve → implement → review → verify → accept) · `/plan` · `/implement` · `/review` · `/verify` · `/ship` · `/bugfix` · `/sync-context` · `/release-check` (pre-release only).
- Procedures: `/adr`, `/sprite`, `/new-character`, `/new-behavior`, `/ai-tool`, `/prompt-eval`, `/ipc-channel`, `/perf`, `/e2e`, `/db-migration`.
- Non-trivial work (new system, IPC contract change, DB schema change, new character, AI tool, local server) goes through a plan first. Small fixes may skip the architect.
