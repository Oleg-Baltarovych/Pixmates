# 021. One-click Claude Code connection: a `pixmates` plugin that reads a per-start connection file

- Status: Accepted (D-57, 2026-12-10; plan rev. 2 accepted D-62, 2026-12-18). Built on `feat/m4b`, owner session
  2026-12-30; ships with `0.2.0` (not released yet). The text below is **as built**; plan `docs/plans/2026-12-10-m4b.md`.
- Date: 2026-12-10 (as built 2026-12-30)
- Amends: ADR 018 §1 (port choice), §2 (hooks transport: command hooks via the plugin), §4 (two accepted
  credentials), §5 (a second, per-start token in a plain file). ADR 018's manual config stays as the fallback.
- SPEC: §7, §9, §10, §12 (M4b)
- Evidence: spike `reports/spikes/2026-12-10-m4b-plugin.md` (Claude Code 2.1.331, Windows PowerShell 5.1).

## Context
M4 connects Claude Code by hand: paste a 9-event hooks block into `~/.claude/settings.json`, run a `claude mcp add`
line, and paste both again after «Новий порт» / «Змінити токен». D-54: too hard for anyone but the developer.
Facts measured by the spike and re-read in the docs (code.claude.com plugins reference, marketplaces, hooks;
2026-12-10):
- A plugin ships `hooks/hooks.json` and `.mcp.json`; a marketplace is a git repo with `.claude-plugin/marketplace.json`
  (relative `source` from the repo root). Users run `claude plugin marketplace add <owner>/<repo>` and
  `claude plugin install <plugin>@<marketplace>`. Auto-update is off by default for third-party marketplaces; a
  `version` in `plugin.json` pins users until it changes.
- **http hook `url` rejects `${VAR}`** (validator and runtime). So hooks that follow a changing port/token must be
  `command` hooks.
- **Exec-form command hooks** (`command: "powershell.exe"` + `args`) need no shell, work with and without Git Bash,
  and substitute `${CLAUDE_PLUGIN_ROOT}` per argument (paths with spaces safe).
- Per event: PowerShell start ≈ 180 ms + script ≈ 150 ms. **`async: true`** returns to Claude Code in 9–33 ms.
  An async hook is **cancelled when the process exits** (`claude -p`: async `Stop` never arrived), so `Stop`
  and `SessionEnd` stay sync. Sync hooks delay Claude Code: UserPromptSubmit ≈ 430 ms, Stop ≈ 343 ms.
- A file read per event picks up a rotated port/token mid-session (proved in one stream-json session).
- **MCP `headersHelper` runs for plugin servers with no trust prompt** (untrusted folder, `-p`). Its environment
  strips credential-looking variables but keeps `APPDATA`, `CLAUDE_PLUGIN_ROOT` and `CLAUDE_CODE_MCP_SERVER_URL`. It
  re-runs on (re)connect and, per the docs, after a 401/403 on a tool call. The MCP `url` is fixed at connect time;
  `${VAR:-default}` works in it but only for processes started after the variable was set.
- A stale file after a crash: a refused loopback connect costs ≈ 2.1 s on Windows (SYN retries), so ≈ 2.4 s per event.
  With a 500 ms timeout it is ≈ 0.9 s.
- `claude plugin validate` passes on the spike files. `userConfig` with `sensitive: true` is substituted into MCP
  `headers` as `${user_config.KEY}` (stored in the OS credential store), but not into `headersHelper`.

### Re-check 2026-12-18 (plan rev. 2; Claude Code changelog up to 2.1.352, 2026-12-17)
Re-read in the official docs on 2026-12-18. Unchanged:
- http hook `url` takes no variables; only `headers` interpolate, and only names listed in `allowedEnvVars`
  ([hooks § HTTP hook fields](https://code.claude.com/docs/en/hooks#http-hook-fields)).
- Exec form = `args` set, no shell. On Windows `command` must be a real `.exe`; substituted paths keep backslashes
  ([hooks](https://code.claude.com/docs/en/hooks), [plugins reference § Environment
  variables](https://code.claude.com/docs/en/plugins-reference)).
- In `-p`, async hooks still running at teardown are killed (`cancelled`).
- Third-party marketplaces have auto-update off by default; `version` pins
  ([install § Keep plugins updated](https://code.claude.com/docs/en/plugins/install#keep-plugins-updated)).
- Plugin `headersHelper` needs no folder trust. The trust rule covers only project `.mcp.json` / local scope.
  Credential-looking variables are removed from its environment
  ([mcp § Use dynamic headers](https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication)).

New or now explicit:
- **`SessionEnd` hooks share a 1.5 s default budget. Timeouts on plugin-provided hooks do not raise it**; only the
  user's `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` does ([hooks](https://code.claude.com/docs/en/hooks)). → §4: the
  script bounds itself to ≤ 1.0 s (connect 500 ms + I/O 500 ms), and `SessionEnd` has no `timeout`.
- **`SessionStart` runs only `command` and `mcp_tool` hooks.** So the plugin's command hook delivers a real session
  start, which the http snippet cannot (D-60).
- **headersHelper:**
  - it runs **in a shell** and is abandoned after 10 s;
  - it runs fresh at session start and on every reconnect;
  - after a 401 / 403 on a tool call it is re-run and the call is retried once;
  - an `Authorization` header from it disables the OAuth fallback.
  - Not documented: what a non-zero exit does. Measured (M4B-00 finding A): Claude Code connects anyway, without
    `Authorization`, and tries OAuth discovery, exactly as for `{}`.
- **A failed remote server needs `/mcp` → Reconnect** (or `/mcp reconnect all`, ≥ 2.1.284) in an interactive
  session. The 15-minute «recent failure» skip applies to **stdio** plugin servers only
  ([mcp § Stdio servers that exit or fail to start](https://code.claude.com/docs/en/mcp)).
- **`claude plugin marketplace add <src> --sparse <paths...>`** limits the git checkout to the named folders (`github`
  / `git` sources) ([plugins CLI reference](https://code.claude.com/docs/en/plugins/cli-reference#plugin-marketplace-add),
  [marketplace reference § sparsePaths](https://code.claude.com/docs/en/plugins/marketplace-reference)).
- **`engines`** needs Claude Code ≥ 2.1.323, and 2.0.15…2.1.75 reject the manifest with it. **`network`** needs
  ≥ 2.1.328 (older versions strip it). **`validate --strict`** turns warnings into failures; since 2.1.281 it also
  checks `.mcp.json` ([plugins reference](https://code.claude.com/docs/en/plugins-reference)).
- **Uninstall** leaves the cached copy under `~/.claude/plugins/cache/` for ≥ 14 days
  ([plugins security](https://code.claude.com/docs/en/plugins/security)).
- Changelog 2.1.345 (2026-12-10): a background hook that fails is now shown, so «always exit 0» matters more.
  2.1.345 also adds `model` / `context_window` to Stop and tool hook input; `parseHook` strips unknown keys.
- Admin `allowManagedHooksOnly` / `strictPluginOnlyCustomization` can block plugin hooks: the manual config is the
  fallback.

Live on the owner box (M4B-00 owner probe 2026-12-22, Claude Code 2.1.345 → 2.1.355; plan «§ M4B-00 results»):
- On Windows the headersHelper shell is `cmd.exe` (`powershell.exe < cmd.exe < claude.exe`).
- A token rotation **and a server restart while a session is connected** recover by themselves: 401 → helper re-run →
  retry, ≈ 0.6 s, no `/mcp` → Reconnect. Reconnect is needed only when the server was not running when Claude Code
  started.
- `SessionEnd` against a dead port: ≈ 0.65 s script time, no message, exit not delayed.

Found in the agent run 2026-12-27 and the owner session 2026-12-30 (`docs/plans/m4b-owner-session.md`):
- **MCP duplicates.** Claude Code connects one server per endpoint, and a manual entry (local / project / user scope)
  ranks above a plugin's ([mcp § Scope hierarchy](https://code.claude.com/docs/en/mcp), re-read 2026-12-30). So a manual
  `pixmates` entry with the same URL hides the plugin's server.
- **Install warning.** `claude plugin install` says «A hook may approve or rewrite every tool call»: it cannot check
  what a script on `PermissionRequest` does.

## Decision
1. **Connection file** `%APPDATA%\Pixmates\claude-code.json`, written by main with a temp file + rename:
   `{"v":1,"port":<int>,"token":"<43 base64url>","pid":<int>,"hooks":<bool>,"mcp":<bool>}`.
   - The path is fixed: `app.getPath('appData')` + `Pixmates`, never `userData`. It is written **only with the
     default profile** (not `isTempProfile`, not under perf / capture switches), so a perf or test run never clobbers
     the real one.
   - It exists **only while the listener runs with hooks or MCP on**. It is rewritten on a feature toggle, a token
     rotation or a new port. It is deleted when both features go off, on `port-busy` / `no-secrets`, and at quit, as
     soon as the listener stops accepting and before the wait for in-flight handlers. A file whose `pid` is not ours is
     left alone.
   - **Sweep.** At start main removes any file already there, whatever its `pid`. Only the default profile writes it,
     after the single-instance lock, so an existing file is a crash leftover.
   - **Tombstone.** If a delete fails (e.g. an antivirus lock), `{"off":true}` is renamed over the file: no token, and
     the scripts refuse it. If that fails too, the state is `failed`, main tries again at its next lifecycle call, and
     that removal takes the file whatever its `pid`.
   - `dev:check-connection` re-reads the file (capped, zod) and compares port, pid, features and the token digest.
   - **No custom ACL.** Node has no Windows ACL API. `fs` `mode` only toggles the read-only attribute, and
     `icacls` would need a `child_process` (ADR 019 allows only git/gh). koffi + `SetNamedSecurityInfoW` would be
     possible, but it buys nothing: `%APPDATA%` already inherits the profile ACL (the user, SYSTEM, Administrators),
     the same boundary as `secrets.json`, and Administrators / SYSTEM can read anything anyway.
2. **Two credentials, one listener.** The stored `devToken` (`safeStorage`, ADR 018 §5) stays for the manual
   config. A **per-start plugin token** (32 random bytes, base64url, memory only, minted at each listener start) goes
   only into the connection file. The guard compares the Bearer against both digests (SHA-256, `timingSafeEqual`, both
   always compared). It tells the route which one matched (`via: plugin | manual`), for status only; both grant the
   same access.
   - Why per start: the plain file never holds the long-lived secret. A copied, backed-up or leaked file is dead after
     a Pixmates restart. And when Pixmates is not running there is no live token anywhere on disk in plain text.
   - «Змінити токен» rotates both tokens and rewrites the file. Manual users re-copy (M4 `copyAgain`, unchanged).
     Plugin users do nothing: hooks re-read the file, and MCP gets a 401, re-runs the helper and retries.
   - `setMaskedTokens` gets the plugin token too (ADR 018 «As built»: `dataBlock` masking).
3. **Port.** `DEV_PLUGIN_PORT` = **47311** (content; mirrored in the plugin's `.mcp.json`, a test ties them).
   - First enable (`dev.port` null) and «Новий порт» try 47311 first, then port 0. The result is stored as today.
   - A stored port is never moved silently: if it is not 47311, settings say that hooks work but plugin MCP does not,
     and offer «Використати порт 47311» (= «Новий порт», confirmed; it also rotates both tokens, and falls back to port 0
     when 47311 is taken).
   - Hooks follow any port (the file). Only plugin MCP needs 47311. Plugin `.mcp.json` url =
     `http://127.0.0.1:${PIXMATES_MCP_PORT:-47311}/mcp`, so a user whose 47311 is taken can set a user variable to
     the port settings show and restart Claude Code. The manual `claude mcp add` line also stays.
4. **Plugin in this repo.** `.claude-plugin/marketplace.json` (marketplace `pixmates`) at the repo root, plugin at
   `plugins/pixmates/`: `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`, `scripts/send.ps1`,
   `scripts/mcp-headers.ps1`, `README.md` (what is sent where, privacy, uninstall).
   - Hooks: the same 9 events as ADR 018 §2, exec form `<PowerShell> -NoProfile -NonInteractive -ExecutionPolicy
     Bypass -File ${CLAUDE_PLUGIN_ROOT}/scripts/send.ps1 <kebab path>`.
     - **Async:** `SessionStart`, `PermissionRequest`, `Notification`, `SubagentStart`, `SubagentStop`,
       `PostToolUseFailure`.
     - **Sync:** `Stop`, `StopFailure` (`timeout: 5`) and `SessionEnd` (no `timeout`: it shares Claude Code's 1.5 s
       budget, which a plugin cannot raise). These events end a turn or a process, and an async hook would be
       cancelled at exit. The script bounds itself to ≤ 1.0 s (re-check 2026-12-18; was ≈ 1.3 s).
     - `SessionStart` is included: command hooks run on it, `http` hooks do not (D-60).
   - Scripts:
     - **Never evaluate input.** stdin bytes are forwarded unparsed (capped at `HOOK_DRAIN_MAX`, else nothing is
       sent). The event argument must be one of the 9 fixed paths. No `Invoke-Expression`, no modules, no dot-source.
     - **The file is validated:** ≤ 4 KiB, then matched whole against one anchored pattern of the exact text main writes
       (`v` = 1, port, 43-character token, pid, the two flags), never parsed as JSON; port ≤ 65535, the needed flag true.
       The block is byte-identical in both scripts (a test).
     - **Liveness:** the pid is a live process **named `Pixmates`** (`GetProcessById`), else nothing is sent. A reused
       pid gets nothing. A dev run (`electron.exe`) gets nothing either: test the plugin on a packaged build.
     - **Request:** `HttpWebRequest` to `127.0.0.1` only, `Proxy = $null`, no redirects, 500 ms connect + 500 ms
       I/O timeout.
     - **Always exit 0 and print nothing.** Exit 2 or JSON on stdout could block `Stop` or decide a
       `PermissionRequest`; the script must never do either.
   - `mcp-headers.ps1`: returns `{"Authorization":"Bearer …"}` only when the file is valid and alive, `mcp` is true,
     and the port in `CLAUDE_CODE_MCP_SERVER_URL` (`http`, host `127.0.0.1`) equals the file's port; otherwise `{}`.
     Always exit 0: a non-zero exit does not skip the server. So a process that squats 47311 while Pixmates is off or on
     another port never receives the token.
   - Versioning: `plugin.json` `version` = the app's `package.json` version (a test enforces it), bumped in each
     release PR (ADR 020). Users update with `claude plugin marketplace update pixmates` + `claude plugin update
     pixmates@pixmates`. The file's `v` is the app ↔ plugin contract: a plugin that does not know `v` sends nothing.
5. **The app still never edits Claude Code's files** (`rules/dev.md`). Settings show the two install commands to copy,
   a connection check and the status; installing the plugin is the user's consent step. So leftover manual config is the
   user's to remove. Settings show «both» when plugin and manual events arrive within `DEV_VIA_BOTH_WINDOW_MS`; the
   plugin README lists what to delete.

## Security (amends ADR 018 §5)
Threat model: other local Windows users, same-user processes, web pages (DNS rebinding), a port squatter, a future
trust prompt.
- **Same-user process.** It can read the file and call the endpoint. It could equally decrypt `safeStorage` (DPAPI
  protects only against other users, SPEC §10), read the manual token from `~/.claude/settings.json`, or read the
  transcripts directly. So the plain file adds no capability. Accepted.
  - It can also **write** the file to point the hooks at its own port. It would receive hook payloads (prompts, last
    messages, cwd), which it can already read from `~/.claude/projects/`. No new capability. Accepted and documented.
- **Other users.** They cannot read or write `%APPDATA%` (profile ACL). They can bind `127.0.0.1:47311` while
  Pixmates is not running. Then no file exists or the pid is dead, so the helper sends no token and the hooks send
  nothing. Claude Code may still connect unauthenticated and list the squatter's tools; that is prompt injection
  into the user's Claude Code, with MCP tool calls still behind Claude Code's own permission prompts.
  - **Residual, accepted.** The planned mitigation (a non-zero helper exit makes Claude Code skip the server) does not
    exist (M4B-00 finding A). It is likelier than ADR 018's stored-port residual, because 47311 is public, but milder:
    the squatter gets no token.
- **Stale file.** The process-name check, the sweep and the tombstone (§1, §4) cover a crash and a failed delete.
  Residual: the pid is reused by another process named `Pixmates`. The token in the file is dead by then (`401`), but whoever
  also holds the old port would receive the hook bodies. It needs a crash, a pid match and a second local account.
- **`%` in the plugin path.** `cmd.exe` expands a defined `%NAME%` in the `headersHelper` line even inside quotes. Then
  the helper does not start and MCP gets no token; hooks (exec form, no shell) are not affected. Accepted: only a process
  that already runs as the user can set such a variable. The way out is the manual config (README; a test pins it).
- **Leftover manual config.**
  - A manual MCP entry with the same URL hides the plugin's server and holds the stored token: it works until «Змінити
    токен», then fails with `401` until it is removed (`claude mcp remove pixmates --scope user`).
  - Manual http hooks keep the port they were copied with. After a port move they fail in every session («Stop hook
    failed … ECONNREFUSED»), also from a project's `.claude/settings.local.json`. Pixmates cannot see them: nothing
    listens on the old port, so «both» stays off.
  - Residual: whoever binds the old port receives those hook bodies and a token that the port move already rotated.
    Same class as ADR 018's stored-port residual; the fix is to delete the entries.
- **Planted `powershell.exe`.** A hook runs in the folder the user opened, and Windows can resolve a bare program name from
  the current folder first. Tested 2026-12-30 with a marker exe in that folder: it runs from a plain `cmd` or Node
  `spawn`, but not from Claude Code 2.1.358, which sets `NoDefaultCurrentDirectoryInExePath`. The plugin does not rely
  on that: `hooks.json` and `.mcp.json` name `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` (a test pins it).
  Windows on another drive needs the manual config.
- **Install warning on `PermissionRequest`.** Accepted, not worked around: the event gives the «needs you» reaction. The
  hook is `async`, prints nothing and always exits 0, so it cannot decide a call. The plugin README explains it.
- **Web pages:** unchanged. Loopback only, exact `Host`, any `Origin` → 403, Bearer.
- **Payload handling:** unchanged. Hook bodies reach the same zod path. Only enums, slots and capped names are kept,
  the answer is always 204, and nothing goes into a prompt.
- **Trust-prompt fallback.** If a future Claude Code gates plugin `headersHelper` or command hooks:
  - MCP falls back to `userConfig.pixmates_token` (`sensitive: true`) with
    `"headers": {"Authorization": "Bearer ${user_config.pixmates_token}"}`. The user pastes the **stored** token
    once (copied by main, never over IPC). It loses one-click and live rotation.
  - Hooks fall back to M4's http config.
  - Both ship as a plugin version bump.

## Consequences
- Positive:
  - Two commands, once.
  - No re-paste after a token rotation or Pixmates restart.
  - No «hook failed» notices while Pixmates is off (the script exits quietly).
  - Settings can tell plugin events from manual ones, and see both configured at once.
  - No `safeStorage` secret on disk in plain text.
- Negative:
  - One PowerShell process per hook event in the user's session (≈ 180 ms CPU, ≈ 3 per turn).
  - Sync `Stop` / `StopFailure` / `SessionEnd` add ≈ 0.35 s each (≤ 1.0 s on a stale file after a crash).
  - Group Policy that pins the execution policy, or an EDR that flags `-ExecutionPolicy Bypass`, can block the
    script. The fallback is the manual config.
  - MCP via the plugin needs port 47311 or a user variable.
  - The marketplace needs `git`. The install command uses `--sparse .claude-plugin plugins`, so only those folders
    and the top-level files are checked out (≈ 0.56 MB instead of 19 MB).
  - Users of the manual config must remove it by hand first (Security, «Leftover manual config»).
  - Claude Code shows the `pixmates` MCP server as failed while Pixmates is off. If Pixmates starts after Claude
    Code, the user runs `/mcp` → Reconnect once (hooks work without it).
- Pixmates idle cost: none measurable (a few small file writes on state changes, two digest compares per request).
- Reviewed by `electron-security-reviewer` 2026-12-22 (guard, file writer, scripts; fixes in the text above).
- `.claude/rules/dev.md` amended with the owner's approval 2026-12-30 (connection file, two credentials, plugin scripts).
