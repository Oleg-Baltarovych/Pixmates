# 019. Git / CI awareness: a fixed-argv `git`/`gh` runner and a pure CI tracker

- Status: Accepted (owner, 2026-12-04, D-50; M4 plan `docs/plans/2026-12-04-m4.md`); §3 amended by D-59 (2026-12-10)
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

## As built (2026-12-09)
M4 code complete (plan `docs/plans/2026-12-04-m4.md` M4-05, M4-13, M4-14, M4-16, M4-24, § M4-08 / M4-13/14 security
review / repo-guard link fixes); owner session M4-25 pending. The decision above stands; these are the deviations and
the accepted residuals.

**Deviations from §1–§4**
- **Slug at pick (§1).** The runner's cwd is never the repo, so `gh repo view` cannot infer it. Two new builders:
  `gitOriginUrl` (`git … remote get-url origin`, never logged: it may hold a credential) → `slugOfRemoteUrl` (github.com
  https / ssh / scp forms only, else `not-github`) → `ghRepoView(slug)` = `gh repo view --json nameWithOwner -- <slug>`
  (positional after `--`) for the canonical name. The pick is then **resolve → user confirms slug + path**
  (`dev:confirm-repo`, held ≤ `DEV_REPO_CONFIRM_TTL_MS`); a stale pick → `superseded`. Slug regex = GitHub's rules
  (owner `[A-Za-z0-9][A-Za-z0-9-]{0,38}`, name `[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}`, no `.` / `..`, no leading `-`).
- **`gitDirs` builder** (`rev-parse --path-format=absolute --absolute-git-dir --git-common-dir`): git must name the same
  dirs the repo guard checked (`gitDirsMatch`), before any other repo call.
- **Hardening prefix (§2).** Every repo call: `git -C <repo> -c core.fsmonitor=false -c core.hooksPath=NUL
  --no-optional-locks --attr-source=4b825dc6…` (empty tree; stops an in-tree `.gitattributes` filter), `status` also
  `--ignore-submodules=all`. `core.fsmonitor=false` alone did not stop a clean filter (reproduced on git 2.56).
- **git ≥ 2.42 required** (`--attr-source`): checked once by `gitVersion`; older git → `unsupported-git`, never run
  without the flag.
- **`--event=push` (§2/§3).** `gh run list --repo=<slug> --branch=<branch> --event=push --limit 1 --json …`; non-push
  rows dropped. `--branch` alone matches a fork's pull request from a same-named branch (someone else's code).
  Trade-off: runs only a pull request triggers (no push run on that branch) are not watched. `--repo=` / `--branch=`
  are single argv entries; every builder re-checks its branded input at runtime (throws).
- **Premise corrected:** «`.git/config` is never cloned» holds for clones only — a folder from an archive or a copy
  brings its whole `.git` (config, `info/attributes`, gitfile, alternates). Hence the **repo guard**
  (`companion/repo-guard.ts`, fs only, reads ≤ `GIT_META_READ_MAX`) before the first git call of every pick, poll and
  probe: `.git` in the picked folder itself (a subfolder pick → `not-repo`); drive root `realpath` first (must stay a
  drive letter); every path part `lstat`ed from the root down (link / junction / other reparse → refused) before any
  read; repo, git dir, common dir local drive-letter paths after `realpath`; config without `include*`,
  `attributesFile` or UNC values; no `filter=` in `info/attributes`; no alternates; git's own entries plain; `refs/` and
  `objects/pack/` walked ≤ `GIT_META_WALK_MAX` 10 000; git dir top level listed. Refused → `unsupported-repo`.
- **Lazy PATH scan:** `git.exe` / `gh.exe` resolved on first use, not at start (quoted entries ok; `.`, relative,
  `C:x`, UNC, `%VAR%` skipped). Env adds `EXEC_ENV_FIXED` to the §2 allow-list (any case in).
- **Exit classes** add `not-installed`, `unsupported-git`, `timeout`, `too-large` (stderr: first
  `EXEC_STDERR_SCAN_MAX` bytes, never logged).
- **Tracker / reader (§3/§4).** Away = sleep · lock · suspend (`ciAwayOf`; hidden is not away); detached HEAD → no `gh`
  call (idle back-off); the red signal waits for the jobs read (≤ `EXEC_TIMEOUT_MS`) so the notice names job / step;
  a failed failure read is not retried for that run; the held failure keeps its branch and is dropped on green,
  restart, quit or another branch; `probe` / `checkGh` single-flight; a CI toggle polls at most once per
  `CI_POLL_ACTIVE_MS` per repo. `CI_LOG_TAIL_MAX` = 3 500 (fits the `CLIPBOARD_MAX` block with names + labels); OSC
  body ≤ `CI_LOG_OSC_MAX`, C1 OSC stripped. Lint `boundary[no-child-process]` + `no-restricted-syntax` (dynamic /
  `require` / `getBuiltinModule`) and `boundary[no-process-binding]`.

**Accepted trade-offs (`--limit 1`, no `run_attempt`):** a re-run of the same id that goes red again after a green is
silent; at the idle cadence a red → green pair between two polls is unseen; an older id re-run listed as latest is
ignored while a higher id was seen.

**Residuals (accepted; each needs a local writer who already runs code as the user, or is a review backstop)**
- Loose objects under `objects/xx/` are not walked (git opens them by name; a link there is still followed by git);
  folders below the git dir top level other than `refs/`, `objects/info/`, `objects/pack/` (`logs/`,
  `worktrees/<other>/`, `rebase-merge/`) are listed at the top only.
- TOCTOU: an entry swapped for a link between the guard's `lstat` and the read / git's read.
- A link in a parent folder of the git dir appearing after the check; the parts of a `subst` drive's target are not
  walked (only the drive root's `realpath` is checked).
- Other reparse tags (ProjFS, WSL / LX symlinks, cloud-files placeholders) read as file or dir; the guard's `opendir`
  may hydrate a OneDrive folder (git's own calls do the same).
- Directory links inside the work tree under `git status` (unconfirmed whether Git for Windows follows them); other
  repo-config keys pointing at local files are not parsed (exec vectors are those listed in § M4-08 results).
- Picking a subfolder of a repo gives `not-repo` (by design: the repo root must be picked).
- The lint matches names and literals: an alias (`const p = process; p.binding(…)`, `const r = require; r(name)`) or a
  computed module name passes it (code review is the backstop).
- Any other tool running `git status` in such a folder (IDE git panel, shell prompt) has the same exposure: the guard
  protects only Pixmates' own git calls.

## Amendment D-59 + M4-25 fixes (2026-12-10)
Owner session M4-25 (plan § «M4-25 owner session results»). Commits 5bd0176, 3430c88, 1abcd03.
- **§3 changed (D-59): asleep is no longer away.** Tracker presence `here | asleep | away`. Asleep (user idle) → polls
  at `CI_POLL_IDLE_MS`, results kept, and `ci.red` wakes the character (`wakes: true`). Away = session locked · PC
  suspended → no poll (a result landing while away is dropped). CI off → no poll.
- **First look at a branch (finding 1).** Still a silent baseline, except a settled red whose run was created after the
  tracker's last good look (any branch; the enable time before the first), ± `CI_RUN_CLOCK_SKEW_MS` 30 s; `run list`
  `createdAt` → an age computed in main (core stays clock-free). Old reds at launch / enable / pick stay silent. The last
  `CI_TOLD_REDS_MAX` 16 red run ids (told or baseline, any branch) are kept → no re-tell on branch switches.
- **Known limit (accepted, tested):** a PC clock behind GitHub by more than the skew makes reds created within that lag
  before the enable look new → told at launch / enable / pick.
- **Poll loop:** the loop never loses its timer (every path re-arms); a poll stuck past `CI_POLL_STUCK_MS` is abandoned
  by a watchdog and the loop goes on; a stuck / stale result is dropped cleanly. Dev builds log one `[dev] ci poll` line
  per poll (`[dev] ci poll <kind> run=<id> <status>/<conclusion> next=<ms>`; dropped from production, `DEV_MARKERS`) — retest aid for finding 2 (later reds silent live, not
  reproduced in tests).
- **Runner exit drain (0e5b2cc, eeb39e0; Ubuntu CI).** A call settled only on the child's `close`, so a grandchild
  holding the inherited pipes (Linux event order: `exit` before `close`) held the call until it ended or the timeout.
  Now a call settles on `close`, or once the pipes stay quiet for `EXEC_EXIT_DRAIN_MS` 500 ms after `exit` (each chunk
  restarts it; the per-call timeout and output caps still bound it); both pipes are destroyed on every settle, data
  after settle is ignored, and `close()` settles pending calls `failed` at once. Grandchildren are not killed (no
  process-tree kill), as before.
