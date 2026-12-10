# 022. MCP client process and stdio launcher: a lazy `mcp-host` utility process in a Job Object, own launcher, main-owned launch consent

- Status: Accepted (D-58, owner 2026-12-10; proposed by architect 2026-12-10, rev. 2 after the AI and security
  design reviews; plan `docs/plans/2026-12-10-m-mcp.md`)
- Date: 2026-12-10
- Amends: ADR 013 §1 (approval mechanism), §2 (stdio spawn path, launch confirmation), §4 (lifecycle, RSS cap);
  ADR 017 follow-up («MCP attaches to the worker lifecycle»); ADR 019 §2 / `rules/security.md` «Processes» (a second
  `child_process` user).
- SPEC: §6.8, §10, §11, §12 (M-MCP)

## Context
ADR 013 (D-24) accepted stdio and Streamable HTTP servers but left open where the client runs. Since then:
- ADR 019 made `companion/exec.ts` the app's only `child_process` user (lint `boundary[no-child-process]`).
- D-53: SDK modules loaded into main stay for good (+6–10 MB); the idle budget is 280 MB with ≈ 4–14 MB headroom.
- The AI worker (ADR 017) holds the API key during a turn and runs with `SystemRoot` as its only env var.
- The SDK's `StdioClientTransport` (subpath `@modelcontextprotocol/client/stdio`) spawns through `cross-spawn`,
  which on Windows wraps `.cmd` shims in a `cmd.exe` command line it builds itself. Node refuses `.cmd`/`.bat`
  without a shell since CVE-2024-27980 (EINVAL).
- `cmd.exe` re-parses its line: `%…%` expands even inside quotes, `!` expands when DelayedExpansion is on in the
  registry (`/d` skips only AutoRun), `/s` strips the first and last quote, npm's `npx.cmd` re-parses `%*`, and
  non-ASCII arguments go through the ANSI code page's best-fit mapping («WorstFit»).
- On Windows a killed parent does not kill its children; `npx → cmd → node` trees can orphan (SPEC §13).
- The settings renderer shows untrusted text (descriptions, stderr). If it could both submit a config and approve its
  launch, a renderer compromise would be code execution (security review B1).

## Decision
1. **Process.** The MCP client runs in its own lazy Electron utility process `mcp-host` (build entry
   `out/main/mcp-host.js`, generic `ai-host/start-worker.ts`, env = `SystemRoot` only). It holds no API key and no
   LLM. Main holds it while the chat is open, a turn or brief runs, or settings test a server; it is killed
   `MCP_LIMITS.idleStopMs` after the last hold. At idle nothing MCP-related is loaded in any process.
2. **Job Object = lifecycle, not containment.** Right after the fork, main (koffi via `sensors/koffi.ts`, kernel32)
   creates a Job with the EXTENDED limits `KILL_ON_JOB_CLOSE`, `PROCESS_MEMORY` (`rssMaxMb`, committed memory, not
   RSS), `JOB_MEMORY` (`jobMemoryMaxMb`) and `ACTIVE_PROCESS` (`processesMax`), **never** `BREAKAWAY_OK` /
   `SILENT_BREAKAWAY_OK`, assigns `mcp-host` and only then sends `job-ready`; the host spawns nothing before it.
   Servers inherit the Job. Stop = close transports, wait `killGraceMs`, `TerminateJobObject`; a main crash closes the
   handle, so the OS ends the tree. Replaces ADR 013 §4's RSS sampling and per-PID tree kill. The Job does not contain
   a hostile server: with the user's rights it can start processes outside the tree (WMI, Task Scheduler), read the
   user's files and decrypt the app's DPAPI secrets. The consent text says so. If the Job cannot be set up, stdio is
   disabled with a visible reason (HTTP still works).
3. **Launch plan in main, spawn in the host.** Main (`mcp-client/launch-plan.ts`) turns a stored, acked config into
   a final plan `{file, args, cwd, env, verbatim}`; the host's `mcp-host/launch.ts` — the **second and last**
   `child_process` user (lint allow-list gets exactly this file) — only spawns a plan it receives (zod-checked), never
   resolves or edits. We implement the SDK `Transport` interface ourselves and never import
   `@modelcontextprotocol/client/stdio`.
   - The exe is resolved at **every launch** to an absolute path from absolute `PATH` entries (as `exec.ts`); if it
     differs from the acked path, the launch waits for a new consent.
   - `.exe` runs directly. An npm cmd-shim (`npx`, `npm`, a package bin shim) whose JS entry can be resolved runs as
     `node.exe <entry.js> <args>` (no `cmd.exe`; MM-00 confirms the shim layout). Any other `.cmd`/`.bat` runs as
     `%SystemRoot%\System32\cmd.exe` with `windowsVerbatimArguments: true` and the line
     `/d /v:off /s /c ""<shim>" "<arg1>" … "<argN>""`, and only when the shim path **and** every arg match the ASCII
     allow-list `[A-Za-z0-9 _.,:=+@#~/\-]`; anything else (incl. `%`, `!`, `^`, quotes, parentheses, non-ASCII) is
     refused with a reason.
   - `shell: false`, `windowsHide`, cwd `userData/mcp/<id>/`, env = allow-list (`SystemRoot`, `PATH`, `USERPROFILE`,
     `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `TEMP`, `TMP`, `HOMEDRIVE`, `HOMEPATH`) + the server's own `env`. The
     allow-list wins: a server `env` key equal (case-insensitively) to an allow-list key, or in `REFUSED_ENV`
     (execution-affecting keys: `NODE_OPTIONS`, `NODE_PATH`, `PATHEXT`, `COMSPEC`, `PYTHONPATH`, `NPM_CONFIG_*`,
     `ELECTRON_*`, … full list in `shared/mcp-config.ts`), is refused at preview.
   - The ack is an HMAC-SHA-256 (per-install key in secrets) over exe path + args + cwd + env keys **and values**, so
     any change needs a new consent; it lives in secrets and never crosses IPC.
   - newline-framed JSON-RPC with the 1 MB message cap (over → disconnect); stderr into a 64 KB ring, masked by main
     with that server's secret values before it is stored or shown.
   The argv comes from the user's own config, never from a model or an IPC field; this is why it is a separate,
   separately reviewed spawner and not a builder in `exec.ts`.
4. **Launch consent is main-owned.** The settings renderer may only ask (`mcp:confirm-launch{id}`). Main opens a modal
   `dialog.showMessageBox(settingsWindow, …)` whose text it builds itself from the resolved plan (exe, args, cwd, env
   keys, the rights warning, an unpinned-`npx` warning), default and cancel = «Скасувати». Only the «Запустити»
   response mints the ack. A forged or replayed renderer payload cannot launch anything.
5. **Approval gate = main**, as for built-ins (M2-13): the worker's MCP `dynamicTool` proxies the call to main, which
   runs `decideToolCall`, holds `ask` calls for the user, and answers with the result or a fixed text. AI SDK
   `toolApproval` is not used; the worker's turn clock pauses through a `tool-wait` message.
6. **Protocol.** 2025 `initialize` era (`versionNegotiation: 'legacy'`) in v1; no client capabilities; no
   elicitation / sampling handlers and `autoFulfill: false`; `listChanged` off (tools re-listed on connect and on
   «Перевірити»). HTTP: the optional server-push GET is answered locally with 405 (spec: «no SSE stream offered»).

## Alternatives considered
- **Client in main.** Fewest hops; the SDK never unloads (D-53) and stdio children would hang off main. Rejected.
- **Client in the AI worker** (ADR 017 follow-up). Saves ≈ 30 MB while chatting; mixes the key holder with a
  code-execution boundary and needs the AI SDK loaded for a settings test. Kept as the fallback if the measured
  «AI + MCP loaded» budget is refused (plan Q2).
- **SDK `StdioClientTransport`.** Less code; `cross-spawn` builds `cmd.exe` lines we do not control, and the lint
  boundary would be bypassed through a dependency. Rejected.
- **Consent as a renderer button + IPC ack.** Simpler UI; a compromised settings renderer could launch any pasted
  command. Rejected (review B1).
- **Show env values in clear instead of refusing keys.** Values are usually API keys; refusing execution-affecting
  keys keeps them masked. Rejected.
- **HTTP only.** Safest; most calendar / notes servers are stdio. Rejected for step 1 (D-24).

## Consequences
- Positive: idle budget unchanged; no orphans even on a main crash; the spawn path is ours, lint-bounded and fed only
  by main; consent cannot be forged from a renderer.
- Negative: a third utility process while MCP is in use (≈ 30–40 MB, measured at MM-25); a Win32 Job binding; a
  custom transport to maintain across SDK pins; some valid configs are refused (non-ASCII args, `%` in args,
  execution-affecting env keys); a native dialog, not the styled settings UI, for consent.
- Follow-ups: MM-00 spike confirms nested Job + `ACTIVE_PROCESS`, the npm shim layout and the synthetic 405; owner
  approves the `rules/security.md` «Processes» wording (plan «Rule proposals»; still pending after D-58); status
  Accepted with the plan (D-58).
