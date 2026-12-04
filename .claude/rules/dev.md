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
  - read-only; the repo is picked by the user, never taken from a hook `cwd`;
  - one runner `companion/exec.ts`: `git.exe` / `gh.exe` resolved to absolute paths from absolute `PATH` entries only (never the current folder); `spawn` with `shell: false`, an allow-listed env, timeout, bounded output;
  - argv only from the named builders in ADR 019 §2 (`git -C <repo> -c core.fsmonitor=false …`, `gh run list`, `gh run view <WatchedRunId>` …); a run id comes only from the core tracker, never from a tool argument or IPC;
  - polling ≥ 60 s; CI logs are untrusted: ANSI stripped, tail-capped, into prompts only as `dataBlock('ci-log')`.
- Logs never contain the token, headers, prompts or hook payload text (route + status only).
