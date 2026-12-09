---
paths:
  - "src/main/companion/**"
  - "src/core/dev/**"
---
# Dev companion rules — SPEC §7; ADR 006, 018, 019

- Everything here is off by default and enabled per feature in settings. Code lives in `src/main/companion/` (`src/main/dev/` is the dev-only capture tree).
- Local server (ADR 018):
  - one `node:http` listener in main on `127.0.0.1` only (never `0.0.0.0` / `localhost`), port stored in settings; runs only while hooks or MCP is enabled;
  - guards in this order: method + path → `Host` exactly `127.0.0.1:<port>` → **any `Origin` header → 403** (Claude Code sends none; a missing Origin is allowed) → `Authorization: Bearer <token>` compared in constant time → `Content-Type: application/json` → body cap per route (numbers in `src/content/`) → rate limit;
  - one per-install token in `safeStorage`; it never crosses IPC (settings show it masked; main writes the real snippet to the clipboard).
- Hooks: Claude Code `http` handlers, `POST /hook/<event>`; strict zod schema per event, `hook_event_name` must match the path; keep only enums, an in-memory session slot and capped `tool_name` / `agent_type`; drop everything else unread. Always answer an empty `204` — never return hook output.
- The app never edits `~/.claude/settings.json` itself. Settings generate a snippet plus instructions; the user applies it.
- MCP server: `@modelcontextprotocol/server` v2, stateless Streamable HTTP (`POST /mcp`, JSON responses), SDK loaded lazily; tools `say`, `emote`, `notify`, `get_handoff` with bounded args.
  `say` text is displayed as a quote attributed to the agent, rate-limited, never stored or fed to a model, and never spoken as the character's own words.
- Events go into the core as typed dev events. The core decides whether and how the character reacts (priority, cooldown, quiet mode).
- Git/CI (ADR 019):
  - read-only; the repo is picked by the user (folder dialog → resolve → the user confirms slug + path, `dev:confirm-repo`), never taken from a hook `cwd`;
  - before the first git call of every pick, poll and probe, `companion/repo-guard.ts` checks the folder's `.git` with fs calls only (`.git` in the picked folder itself, every path part `lstat`ed from the drive root, local drive-letter dirs after realpath, no `include*` / `attributesFile` / UNC config value, no `filter=` in `info/attributes`, no alternates, `refs/` + `objects/pack/` walked ≤ `GIT_META_WALK_MAX`); then `gitDirs` must name the same dirs; refused → `unsupported-repo`;
  - one runner `companion/exec.ts`: `git.exe` / `gh.exe` resolved on first use to absolute paths from drive-absolute `PATH` entries only (never the current folder, relative, `C:x`, UNC or `%VAR%` entries); `spawn` with `shell: false`, cwd = the app's own dir, an allow-listed env, timeout, bounded output; stderr only classified, never logged;
  - argv only from the named builders (ADR 019 §2 + «As built»): `gitVersion`, `gitDirs` (`rev-parse --path-format=absolute --absolute-git-dir --git-common-dir`), `gitBranch`, `gitDirtyCount` (count only), `gitOriginUrl` (`remote get-url origin`, pick only, never logged), `ghAuthStatus`, `ghRepoView` (`repo view --json nameWithOwner -- <slug>`, pick only), `ghRunList` (`--repo=` / `--branch=` single entries, `--event=push`, `--limit 1`), `ghRunJobs`, `ghRunLogFailed`; each builder re-checks its branded input;
  - every repo call carries `-C <repo> -c core.fsmonitor=false -c core.hooksPath=NUL --no-optional-locks --attr-source=<empty tree>` (`status` also `--ignore-submodules=all`); git < 2.42 is refused (`unsupported-git`), never run without `--attr-source`;
  - a run id comes only from the core tracker (`WatchedRunId`), never from a tool argument or IPC; only push runs are watched;
  - polling ≥ 60 s; CI logs are untrusted: ANSI / OSC / C1 stripped, tail-capped, into prompts only as `dataBlock('ci-log')`.
- Logs never contain the token, headers, prompts or hook payload text (route + status only).
- Untrusted text reaching a prompt passes `dataBlock`, which masks dev-token pieces ≥ 24 chars and base64url runs ≥ 24 after `Bearer` / `Authorization:` for every kind (ADR 018 «As built»); keep the live + stored token wired through `setMaskedTokens`.
