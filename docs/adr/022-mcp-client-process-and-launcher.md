# 022. MCP client process and stdio launcher: a lazy `mcp-host` utility process in a Job Object, own launcher

- Status: Proposed (architect, 2026-12-10; plan `docs/plans/2026-12-10-m-mcp.md`)
- Date: 2026-12-10
- Amends: ADR 013 §1 (approval mechanism), §2 (stdio spawn path), §4 (lifecycle, RSS cap); ADR 017 follow-up
  («MCP attaches to the worker lifecycle»); ADR 019 §2 / `rules/security.md` «Processes» (a second `child_process`
  user).
- SPEC: §6.8, §10, §11, §12 (M-MCP)

## Context
ADR 013 (D-24) accepted stdio and Streamable HTTP servers but left open where the client runs. Since then:
- ADR 019 made `companion/exec.ts` the app's only `child_process` user (lint `boundary[no-child-process]`).
- D-53: SDK modules loaded into main stay for good (+6–10 MB); the idle budget is 280 MB with ≈ 4–14 MB headroom.
- The AI worker (ADR 017) holds the API key during a turn and runs with `SystemRoot` as its only env var.
- The SDK's `StdioClientTransport` (subpath `@modelcontextprotocol/client/stdio`) spawns through `cross-spawn`,
  which on Windows wraps `.cmd` shims in a `cmd.exe` command line it builds itself. Node refuses `.cmd`/`.bat`
  without a shell since CVE-2024-27980 (EINVAL).
- On Windows a killed parent does not kill its children; `npx → cmd → node` trees can orphan (SPEC §13).

## Decision
1. **Process.** The MCP client runs in its own lazy Electron utility process `mcp-host` (build entry
   `out/main/mcp-host.js`, generic `ai-host/start-worker.ts`). It holds no API key and no LLM. Main holds it while
   the chat is open, a turn or brief runs, or settings test a server; it is killed `MCP_LIMITS.idleStopMs` after the
   last hold. At idle nothing MCP-related is loaded in any process.
2. **Job Object.** Right after the fork, main (koffi, kernel32) creates a Job with `KILL_ON_JOB_CLOSE` and a
   per-process memory limit (`MCP_LIMITS.rssMaxMb`), and assigns `mcp-host` to it; servers it spawns inherit the job.
   Stop = close transports, wait `killGraceMs`, `TerminateJobObject`. A main crash closes the handle, so the OS ends
   the tree. Replaces ADR 013 §4's RSS sampling and per-PID tree kill. If the Job cannot be set up, stdio is
   disabled with a visible reason (HTTP still works).
3. **Own stdio launcher** `src/main/mcp-host/launch.ts`, the **second and last** `child_process` user (lint
   allow-list gets exactly this file). We implement the SDK `Transport` interface ourselves and never import
   `@modelcontextprotocol/client/stdio`:
   - the exe resolves once to an absolute path from absolute `PATH` entries (as `exec.ts`); `.exe` runs directly;
     `.cmd`/`.bat` only as `%SystemRoot%\System32\cmd.exe /d /s /c <abs shim> <args>`, and only when every arg
     matches a safe charset (no `% ! ^ & | < > " ( )`, CR, LF); otherwise refused with a reason;
   - `shell: false`, `windowsHide`, cwd `userData/mcp/<id>/`, env = allow-list (`SystemRoot`, `PATH`, `USERPROFILE`,
     `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `TEMP`, `TMP`, `HOMEDRIVE`, `HOMEPATH`) + the server's own `env`;
     never `ELECTRON_*`, `NODE_OPTIONS` or Pixmates keys;
   - launch only with a launch ack whose fingerprint (exe path + args + env keys) matches the current config;
   - newline-framed JSON-RPC with the 1 MB message cap (over → disconnect), stderr into a 64 KB ring.
   The argv comes from the user's own config, not from a model or IPC field; this is why it is a separate,
   separately reviewed spawner and not a builder in `exec.ts`.
4. **Approval gate = main**, as for built-ins (M2-13): the worker's MCP `dynamicTool` proxies the call to main, which
   runs `decideToolCall`, holds `ask` calls for the user, and answers with the result or a fixed denied text. AI SDK
   `toolApproval` is not used; one gate, in main, and the worker's turn clock pauses through a `tool-wait` message.
5. **Protocol.** 2025 `initialize` era (`versionNegotiation: 'legacy'`) in v1; no client capabilities; no
   elicitation / sampling handlers and `autoFulfill: false`; `listChanged` off (tools are re-listed on connect and
   on «Перевірити»).

## Alternatives considered
- **Client in main.** Fewest hops; the SDK never unloads (D-53) and stdio children would hang off main. Rejected.
- **Client in the AI worker** (ADR 017 follow-up). Saves ≈ 30 MB while chatting; mixes the key holder with a
  code-execution boundary and needs the AI SDK loaded for a settings test. Kept as the fallback if the measured
  «AI + MCP loaded» budget is refused (plan Q2).
- **SDK `StdioClientTransport`.** Less code; `cross-spawn` builds `cmd.exe` lines we do not control, and the lint
  boundary would be bypassed through a dependency. Rejected.
- **HTTP only.** Safest; most calendar / notes servers are stdio, so the brief would need OAuth first. Rejected for
  step 1 (D-24).

## Consequences
- Positive: idle budget unchanged; no orphans even on a main crash; the spawn path is ours and lint-bounded; the
  policy stays in pure core + main.
- Negative: a third utility process while MCP is in use (≈ 30–40 MB, measured at MM-25); a Win32 Job binding; a
  custom transport to maintain across SDK pins.
- Follow-ups: MM-00 spike confirms `utilityProcess` can spawn and be nested in a Job; owner approves the
  `rules/security.md` «Processes» wording; status → Accepted with the plan.
