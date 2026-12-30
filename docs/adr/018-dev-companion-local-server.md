# 018. Dev companion local server: one loopback listener, Claude Code HTTP hooks, stateless MCP, one token

- Status: Accepted (owner, 2026-12-04, D-50; M4 plan `docs/plans/2026-12-04-m4.md`)
- Date: 2026-12-04
- Amended by: ADR 021 (Accepted, built in M4b): adds the `pixmates` Claude Code plugin as the main route (command hooks,
  9 events with `SessionStart`), a second, per-start plugin token in a connection file, and a preferred port 47311
  before port 0. The http hooks and `claude mcp add` line below stay as the manual fallback, on the same listener.
- Refines: ADR 006 (dev companion). Touches ADR 017 §3 (build allow-list) and §1 (bubble reused for notices).
- SPEC: §7, §10, §11, §12 (M4)

## Context
ADR 006 fixed the what: a localhost hooks endpoint and a local MCP server (`say`, `emote`, `notify`, `get_handoff`),
off by default, token + `Origin`/`Host` checks. M4 needs the how. Facts checked 2026-12-04:
- **Claude Code hooks** (code.claude.com/docs/en/hooks): handler types `command`, `http`, `mcp_tool`, `prompt`,
  `agent`. An `http` handler POSTs the event JSON (`Content-Type: application/json`) to `url`; `headers` may interpolate
  env vars listed in `allowedEnvVars`; default `timeout` 600 s. 2xx + empty body = success; non-2xx, a connection
  failure or a non-JSON 2xx body = a non-blocking error (the action proceeds; the user sees a «hook failed» notice).
  A 2xx JSON body is parsed as hook output and can carry decisions (e.g. `PermissionRequest` allow/deny). `async` exists
  for `command` hooks only. Matching hooks run in parallel. Settings structure `hooks → <Event> → [{matcher, hooks:
  [handler]}]` in `~/.claude/settings.json` (user) or `.claude/settings*.json` (project).
- Event inputs used (common: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`):
  `SessionStart{source}`, `SessionEnd{reason}`, `Stop{last_assistant_message, …}`, `StopFailure{error: enum}`,
  `PostToolUseFailure{tool_name, tool_input, error, is_interrupt?}`, `PermissionRequest{tool_name, tool_input}`,
  `Notification{message, title?, notification_type}`, `SubagentStart{agent_id, agent_type}`,
  `SubagentStop{agent_id, agent_type, last_assistant_message}`. Several carry unbounded text (tool input, messages).
- **Claude Code MCP** (code.claude.com/docs/en/mcp): `claude mcp add --transport http <name> <url> --header
  "Authorization: Bearer …" --scope user`; JSON form `{"type": "http", "url", "headers"}`; `${VAR}` expansion in
  headers.
- **`@modelcontextprotocol/server` 2.4.0** (npm `latest`, 2026-10-23; deps `@modelcontextprotocol/core` 2.4.0 +
  `zod` ^4.2.0, our `zod` 4.6.7 satisfies it). `createMcpHandler(factory, { responseMode: 'json' })` serves web-standard
  `Request`/`Response`, a fresh `McpServer` per request (stateless). The handler validates no `Host`, no `Origin`, no
  token: the docs say to bind loopback and put the guards in front. `@modelcontextprotocol/node` 2.1.2 (the Node
  adapter) depends on `hono` + `@hono/node-server`.

## Decision
1. **One listener, in main.** A `node:http` server on `127.0.0.1` only (never `0.0.0.0`, never `localhost`), port
   chosen once by binding port 0 at first enable and stored in settings (`dev.port`); a busy port at a later start →
   status `port-busy` and a «new port» action (configs must be re-copied). It runs only while hooks or MCP is enabled.
   Server limits: `maxConnections`, `headersTimeout`, `requestTimeout`, one body cap per route (content numbers).
   Code lives in `src/main/companion/` (not `src/main/dev/`, which is the dev-only capture tree under `DEV_MARKERS`).
2. **Hooks = Claude Code `http` handlers, one path per event.** `POST /hook/<event>` (`session-start`,
   `permission-request`, `notification`, `stop`, `stop-failure`, `post-tool-use-failure`, `subagent-start`,
   `subagent-stop`, `session-end`), `timeout: 2`, no `onFailure`. The event is known from the path, so an oversized body
   (a huge `tool_input`) is drained up to a hard cap, answered `204`, and still produces the event without fields.
   A body within the cap is parsed with a zod schema per event that validates only the kept fields and drops unknown keys (Claude Code adds fields between versions; M4-00); unknown enum values map to `other`; `hook_event_name` must match the path. Kept
   fields only: event kind, a session slot (main maps `session_id` to a small in-memory slot, never stored or logged),
   `StopFailure.error` (enum), `Notification.notification_type` (enum), `PostToolUseFailure.is_interrupt`, and
   `tool_name` / `agent_type` (charset `[A-Za-z0-9_:.-]`, ≤ 64). Every other field (`cwd`, paths, messages, tool input,
   error text, last assistant message) is dropped unread. **The response is always an empty `204`** for an authorised
   request: Pixmates never returns hook output, so it can never allow, deny or inject anything into Claude Code.
   Rejected: `command` hooks (`curl.exe` with `async: true`) — no blocking, but shell-form command hooks on Windows need
   Git Bash or PowerShell quoting, and a failing shell-form `PermissionRequest` command hook can block the action.
3. **MCP = Streamable HTTP, stateless, JSON responses**, `POST /mcp` through `createMcpHandler(factory, {responseMode:
   'json'})` from `@modelcontextprotocol/server` (exact pin). Our own ≈ 30-line Node ↔ `Request`/`Response` bridge
   (Node ≥ 22 globals), not `@modelcontextprotocol/node` (pulls Hono for nothing). `GET`/`DELETE /mcp` → `405`. No
   stdio shim in v1 (a shim is a second executable to ship and sign). The SDK is loaded by a dynamic `import()` on the
   first `/mcp` request only, into the named chunk `chunks/mcp-server.js`, added to `MAIN_BUNDLE_FILES` (ADR 017 §3
   allow-list grows by one file; still no AI SDK in `index.js`). Tools: `say`, `emote`, `notify`, `get_handoff`, with
   strict bounded schemas; server `instructions` empty. `responseMode: 'json'` covers the 2026-07-28 protocol only; older clients get the SDK's SSE fallback (one event, then close), so the bridge streams the body through and sets `keepAliveMs: 0` (M4-00).
4. **Guards, in this order, shared by both routes:** method + path → `Host` must equal `127.0.0.1:<port>` exactly →
   **any `Origin` header → `403`** (Claude Code sends none; every browser `fetch` sends one, so this stops DNS
   rebinding and cross-site POSTs; `.claude/rules/dev.md` «reject a missing Origin» would block Claude Code itself) →
   `Authorization: Bearer <token>` compared in constant time on SHA-256 digests → `401` → `Content-Type:
   application/json` → `415` → body cap → per-route token-bucket rate (hooks over the rate: `204` + dropped, so Claude
   Code shows no error; MCP: `429`). Logs carry route + status code only, never the token, headers or body text.
5. **Token provisioning.** One per-install token (32 random bytes, base64url) in `secrets.json` (`safeStorage`, new
   slot `devToken`); no `safeStorage` → the dev servers cannot be enabled (reason shown). **The token never crosses
   IPC:** the settings page shows the snippets with the token masked; «Copy» asks main, which writes the real snippet
   to the clipboard. Snippets: the hooks JSON block for `~/.claude/settings.json` (user scope; the user merges it) with
   the token as a literal header, and the one-line `claude mcp add --transport http pixmates http://127.0.0.1:<port>/mcp
   --scope user --header "Authorization: Bearer <token>"`. «Rotate token» invalidates both. Literal over `${VAR}`: an
   env var needs a user-level variable set by hand; the token protects a local, same-user endpoint, and Claude Code's
   settings file is as readable to that user as DPAPI is (SPEC §10).
6. **Nothing from the wire reaches a prompt in M4.** Hook fields become typed core signals; MCP `say` / `notify` text
   is shown as an attributed quote (plain text, cleaned, capped) and is never stored in history or sent to a model.

## Consequences
- Positive: one port, one token, one guard; Claude Code is configured with two pastes; payload text never touches
  logs, DB or prompts; nothing resident when off; the MCP SDK costs memory only after the first MCP call.
- Negative: while Pixmates is not running, each configured hook shows a «hook failed» notice in Claude Code (a
  connection refusal is fast; the user can remove the hooks). A port taken by another program needs a re-paste.
  The SDK module stays loaded once used (main cannot unload modules, ADR 017).
- Follow-ups: owner amends `.claude/rules/dev.md` (path `src/main/companion/**`, «reject any Origin», body cap per
  route, the `gh`/`git` allow-list of ADR 019); `electron-security-reviewer` reviews M4-09…M4-11.

## As built (2026-12-09)
M4 code complete (plan `docs/plans/2026-12-04-m4.md` M4-01, M4-09…M4-11, M4-16…M4-18, M4-23, M4-24); owner session
M4-25 pending. The decision above stands; these are the deviations and the accepted residuals.

**Deviations from §1–§6**
- **Guard order (§4)** as built: route lookup → `404`, method → `405` (before `Host`: they reveal only that the
  listener exists, which the open port already does) → `Host` exact → any `Origin` → `403` → Bearer on SHA-256 digests
  (`timingSafeEqual`), token read per request → `401` → `Content-Type` `application/json` (any case, params ok) →
  `415` → **declared** `Content-Length` vs the route cap (hook: over cap → drained, event without fields; over
  `HOOK_DRAIN_MAX` → connection destroyed unanswered; `/mcp` → `413`) → rate. A chunked body is capped while read.
  Every rejection answers `Connection: close`. `/mcp` refuses a body with a `__proto__` key at any depth (`400`) before
  the SDK; `authorization` / `cookie` / `proxy-authorization` never reach the SDK's `Request`.
- **Two hook buckets** (§4 said one): lifecycle `HOOK_LIFECYCLE_RATE` {16, 120/min}, activity (`SubagentStart/Stop`,
  `PostToolUseFailure`) `HOOK_ACTIVITY_RATE` {30, 240/min}. Session slots: `Map`, ≤ `DEV_SLOTS_MAX`, minted ≤
  `DEV_SLOT_MINT_RATE`, plus a per-row `globalFloorMs` in the core (id rotation cannot buy reactions).
- **Server limits (§1):** `LOCAL_SERVER` adds `keepAliveTimeoutMs` and `checkIntervalMs` 1 s; quiet logs (first line
  per kind, then `(+N more)` ≤ once per `LOCAL_SERVER_LOG_GAP_MS`).
- **Exclusive bind, as proven (§1):** Node's `exclusive: true` is cluster-only, not `SO_EXCLUSIVEADDRUSE`. Proven:
  `EADDRINUSE` when another socket holds the port; by hand, a same-user `SO_REUSEADDR` bind on the listening port was
  refused `WSAEACCES` by libuv's Windows bind (not re-checked inside Electron's Node or across users).
- **«New port» rotates the token** too (whoever held the port may have the old one); a failed rotation binds nothing.
- **MCP (§3):** both protocol eras served (2026-07-28 JSON; 2025 legacy leg answers SSE, one event; `keepAliveMs: 0`).
  Tool annotations: not read-only, not destructive, closed-world. `get_handoff` result = one JSON text `{none:true}` |
  `{note?, drafted_after_external_data, created_at, task:{title, body}}` (`note` fixed, only when tainted, first key);
  a tool throw → log name only + fixed `MCP_RESULT.toolFailed`. Take = one `UPDATE … RETURNING` in `BEGIN IMMEDIATE`.
- **Notices (§6, ADR 017 §1 reuse):** core `Notice` effect → `companion/notices.ts` → the bubble log, or the bubble
  window in notice mode via `showInactive()` (no focus, no AI worker hold). New channels: event `chat:notice`, sends
  **`chat:notice-hold{held}`** (hover ∨ focus) and **`chat:notice-size{heightDip}`** (main clamps to
  `CHAT_NOTICE.minDip` 96 … `maxDip` 240); `chat:state.mode` `chat | notice`, `chat:state.ciFailure`. Show time
  `NOTICE_SHOW_MS` + `NOTICE_READ_MS_PER_CHAR` per char ≤ `NOTICE_SHOW_MAX_MS`; hold capped `NOTICE_HOLD_MAX_MS`.
  The notice bubble follows the character and hides with it.
- **Token masking everywhere in `dataBlock` (§5/§6, M4-24):** before escaping, every kind (clipboard, tool results,
  memory, history, ci-log, dev-status, …) goes through `maskTokens` with the live + stored token (`setMaskedTokens`):
  any piece of ≥ `TOKEN_PIECE_MIN` 24 consecutive token characters (whitespace allowed between them: wrapped or partial
  copies) and any base64url run ≥ 24 after `Bearer` / `Authorization:` → `TOKEN_MASK`. The clipboard is pre-cut raw to
  `CLIPBOARD_MAX × CLIPBOARD_SCAN` + 2 × token before normalize → mask → cut. Snippet previews refuse any token
  character after the mask. Hook / MCP text still reaches no prompt.
- **Perf switches and the temp-profile gate:** production switch `--perf-dev-companion` (own listener, per-run
  in-memory token, the 9 hook routes into the real stage, one hook burst at `PERF_DEV_HOOK_BURST_MS`, one MCP
  `initialize` + `tools/list` at `PERF_DEV_MCP_CALL_MS`) and `--perf-dev-ci-repo=<abs>` (picks the repo, `dev.ci` in
  memory only, `perfDevSettings`). Honoured only when `isTempProfile`: `--user-data-dir` that differs from the default
  profile, compared as given and via the `realpath` of its nearest existing ancestor, case-insensitive (an 8.3 name or a
  junction onto the real profile is the real profile); otherwise ignored with a log line.
- **Wiring:** `companion/wire.ts` `startDevCompanion` builds it all in `ready`; `companion/dev-events.ts` (hook / MCP
  events, handoff takes) closes first at quit, so a late call reaches no stage / chat / DB (`get_handoff` answers none);
  the quit waits ≤ `LOCAL_SERVER_CLOSE_MAX_MS` for the listener and in-flight handlers, then the DB closes.

**Memory (D-53).** The SDK costs ≈ +6…7 MB in main once loaded (protocol zod schemas ≈ 6 MB, Ajv via
`_shims` ≈ 1 MB) and stays (ADR 017); listening + hook routes ≈ +2 MB. Measured after the first MCP call: maid
288.9 / 274.4, kitsune 281.0 MB (gpu spread ±10 MB) vs the 280 MB gate → owner chose a separate budget: **≤ 295 MB with
the dev companion on after the first MCP call** (ADR 007 note); idle 280 unchanged. Not done (options for later): alias
`_shims` to drop Ajv (≈ 1 MB); serve `initialize` / `tools/list` without the SDK (≈ 6–10 MB, a redesign of §3).

**Residuals (accepted)**
- While Pixmates is not running, another local process can bind the stored port and receive the bearer token Claude
  Code sends (at start our bind fails → `port-busy`; «new port» also rotates the token).
- `maskTokens` misses a token piece shorter than 24 characters (by design: shorter runs could match by chance; 24
  base64url chars = 144 bits) and a base64url run < 24 after `Bearer`.
- Before M3, notices can appear over a fullscreen app (D-50 Q6).

**M4-25 fixes (2026-12-10; commits 05f39d2, 666bf9a)**
- A dev toggle's listener stop is bounded by `LOCAL_SERVER_CLOSE_MAX_MS` (as the quit is): an in-flight MCP call no
  longer hangs the settings page after a toggle-off (finding 5).
- The Node ↔ web-response bridge always settles, also when the response closed before it started listening.
- Known gap (follow-up): a `get_handoff` whose response is lost after the take is consumed — the task is `taken` but
  Claude Code never saw it.
- Rotate / new port needs a manual re-add of the MCP line + hooks and a Claude Code restart (finding 3) → solved by
  M4b (ADR 021).

**M4-25 retest fixes (2026-12-11, D-60; commits 35f0b88, 7843f7b, f783539)**
- **No http `SessionStart` (amends §2):** Claude Code runs only `command` / `mcp_tool` hooks on `SessionStart`, so
  the start wave never played (finding 7). The hooks snippet registers **8 events** without it; `/hook/session-start`
  stays served (`204`) for old snippets. Hook → signal: `SessionStart` (legacy, old snippets) → `session-start`.
- **Implied start:** the first hook of a session slot the core has not seen (new, or pruned after `DEV_SLOT_TTL_MS`,
  evicted past `DEV_SLOTS_MAX`, or ended before), other than `SessionEnd`, also counts as the session's start: the
  `agent.session-start` greeting (wave) comes with it under its own rules — global cooldown 10 min, never wakes a
  user-idle sleeper, dropped while hidden or away. If the hook's own reaction outranks the greeting (needs-you 90,
  done / failed 65 > 50), that reaction plays first and the greeting waits in the dev queue right behind it (up to
  `DEV_PENDING_MAX_AGE_MS`; none if that reaction woke a user-idle sleeper). Otherwise the greeting plays first and the
  hook's own reaction queues behind it. An explicit `session-start` never greets twice.
- Rejected: a `command` hook for `SessionStart` (spawns `curl` with the token on a command line); dropping the start
  wave. M4b's command hooks (ADR 021) could carry `SessionStart` — decided there.
- **CI chip (finding 6):** `explain-ci` is available without a provider (template answer); the chip is sendable
  whatever the provider status, gated only by a running turn and an unacknowledged disclosure while a provider is on.
