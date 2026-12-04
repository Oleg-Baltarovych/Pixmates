# 019. Git / CI awareness: a fixed-argv `git`/`gh` runner and a pure CI tracker

- Status: Proposed (architect, 2026-12-04; for the M4 plan `docs/plans/2026-12-04-m4.md`)
- Date: 2026-12-04
- Refines: ADR 006 («Optional: git state, last Actions run via `gh`»); D-24 («Why is CI red?» via `gh`).
- SPEC: §6.4 (`get_dev_status`, `get_ci_failure`), §7, §10, §12 (M4)

## Context
SPEC §7 wants the branch and dirtiness of «the current repo», the last GitHub Actions run, a reaction to red/green and
`gh run view <id> --log-failed` read once per red run, with fixed argv, no shell, and the `id` only from our own
watcher. Risks specific to Windows and to git:
- Node/libuv resolves a bare `git` / `gh` by searching the **current directory first**, then `PATH`: a `git.exe`
  planted in a repo folder would run if we spawned with `cwd` = the repo.
- `git status` in a repo whose config sets `core.fsmonitor` runs that program (a known git code-execution vector).
- `gh` logs can be megabytes; job and step names come from the repo's workflow YAML (attacker-controlled on a PR).
- «The current repo» has no reliable source: the hook `cwd` is untrusted payload text and is dropped (ADR 018).

## Decision
1. **The repo is picked by the user** (settings, Electron folder dialog in main). Main stores the absolute path and
   the `owner/name` slug read once with `gh repo view --json nameWithOwner` (zod: `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`).
   No repo picked → git/CI features hidden. (Suggesting the folder Claude Code works in = follow-up.)
2. **One runner, `companion/exec.ts`**, the only `child_process` user in the app:
   - executables resolved once to absolute paths by scanning `PATH` entries that are absolute (never the cwd, never a
     relative entry) for `git.exe` / `gh.exe`; missing → feature state `not-installed`;
   - `spawn(absPath, argv, { shell: false, windowsHide: true, cwd: <app's own dir> })`; git always gets `-C <repo>`;
   - argv is built only by named builders (allow-list, nothing else can be spawned):
     `git -C <repo> -c core.fsmonitor=false --no-optional-locks rev-parse --abbrev-ref HEAD`,
     `git … status --porcelain=v1 --untracked-files=no` (count only),
     `gh auth status --hostname github.com` (exit code only), `gh repo view --json nameWithOwner` (repo pick only),
     `gh run list --repo <slug> --branch=<branch> --limit 1 --json databaseId,status,conclusion,workflowName,headBranch,event,createdAt,url`,
     `gh run view <id> --repo <slug> --json jobs`, `gh run view <id> --repo <slug> --log-failed`;
   - `<id>` is a positive safe integer typed `WatchedRunId`, constructible only by the tracker from a parsed
     `run list` row (no tool argument or IPC field carries a run id); `<branch>` passes `git check-ref-format`-style
     rules, never starts with `-`, and uses the `--branch=` form;
   - env = allow-list (`SystemRoot`, `PATH`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `TEMP`, `TMP`,
     `HOMEDRIVE`, `HOMEPATH`) + `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`,
     `GIT_OPTIONAL_LOCKS=0`; never `ELECTRON_*`, `NODE_*` or any key;
   - per-call timeout (kill our own child on expiry), stdout kept in a bounded ring (JSON calls: refuse over the cap;
     the log call: keep the last `CI_LOG_READ_MAX` bytes), stderr discarded except an exit classification
     (`not-authed`, `not-found`, `rate-limited`, `failed`).
3. **Pure tracker in core** (`core/dev/ci.ts`): `ciStep(state, snapshot, now)` → next state + at most one signal
   (`red{runId}` once per run id, `green` only after a red on the same branch, `running`), and the next poll delay:
   `CI_POLL_ACTIVE_MS` (≥ 60 s) while a run is in progress or a Claude Code event arrived within
   `CI_ACTIVE_WINDOW_MS`, else `CI_POLL_IDLE_MS`; no polling while asleep / locked / suspended or with CI off.
4. **The failure is read once per red run** (`--json jobs` → first failed job + step names; `--log-failed` → tail),
   cached in memory for that run only. Text pipeline: decode UTF-8 (lossy) → strip ANSI CSI/OSC and Cc (but LF/tab) →
   cut to the last `CI_LOG_TAIL_MAX` characters on a line boundary. Names: `cleanName`, ≤ 96. It reaches a prompt only
   through `get_ci_failure` / the «Чому червоний?» attachment as `dataBlock('ci-log')` (new kind) and taints the turn.
   Without an LLM, the chip answers with a template naming the job and step (plain UI text, i18next-escaped).

## Alternatives considered
- GitHub MCP / REST with a PAT: a second credential to store, and MCP is M-MCP's boundary (ADR 013). Rejected (D-24).
- Repo from the hook `cwd`: untrusted, changes per session. Rejected for v1; a «watch this folder?» prompt later.
- `execFile` with `maxBuffer`: kills on overflow instead of keeping the tail. Rejected for the log call.

## Consequences
- Positive: one auditable spawn site; no binary planting; no repo-config code execution through status; logs never
  grow main's memory past the cap; key-free (needs only the user's `gh` login).
- Negative: `gh` must be installed and logged in; each poll spawns `gh.exe` (Go, short-lived) — measured in M4 perf.
- Follow-ups: owner amends `.claude/rules/dev.md` and `security.md` allow-lists to this exact list.
