# 016. System data for AI tools: own Win32 reader over koffi, not `systeminformation`

- Status: Accepted (owner, 2026-12-01, D-42)
- Date: 2026-11-30
- SPEC: §2 (stack row "Дані системи"), §6.4 (built-in tools), §10, §11 (`sensors/system`); plan `docs/plans/2026-11-30-m2.md` (F2, M2-12)

## Context
The M2 built-in tools (`get_system_summary`, `get_top_processes`, `get_disk_usage`, `get_network_status`) need memory,
CPU, uptime, battery, volumes, the top processes by CPU/RAM and the online state. SPEC §2 named `systeminformation`
for this. On Windows its `processes()` gets the list through `util.powerShell()`, which runs
`Get-CimInstance Win32_Process … | ConvertTo-Json` through `child_process` (checked 2026-11-30 in the upstream
`lib/processes.js`). Other calls also shell out to PowerShell or WMI. That is against the security rule
(`rules/security.md`): no `child_process` in the app except the allow-listed `git`/`gh` calls. It would also start a
PowerShell process (≈ 1 s, tens of MB) on every tool call, and it adds a large CJS dependency to main, where the M2 RAM
headroom is 4–14 MB. ADR 014 already ships koffi with small, validated Win32 bindings for window bounds.

## Decision
An own on-demand reader, `src/main/sensors/system.ts` (interface) + `system.win32.ts` (koffi), loaded lazily on the
first tool call. Nothing runs at idle. It uses:
- Memory: `GlobalMemoryStatusEx`. Uptime: `os.uptime()`. CPU load: `GetSystemTimes`, two samples `TOP_SAMPLE_MS` apart.
- Processes: a Toolhelp32 snapshot (`CreateToolhelp32Snapshot` / `Process32FirstW` / `Process32NextW`) for the pid and
  exe name. Per pid, `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` → `GetProcessTimes` (two snapshots →
  CPU %) and `K32GetProcessMemoryInfo` (private bytes). A process that refuses access is skipped. Output is ≤ 10 rows,
  with names capped and sent to prompts only as untrusted data blocks.
- Disks: `GetLogicalDrives` + `GetDiskFreeSpaceExW` (fixed drives only, `GetDriveTypeW`).
- Battery and power: `GetSystemPowerStatus`. Network: Electron `net.isOnline()`. No IP addresses (SPEC §10).
- No window titles, no command lines and no process paths (exe name only).
- Every value is validated: finite numbers, bounded counts, names NFC with no control or bidi characters.
- A binding failure degrades the tool to an in-character "can't see that" result plus one `[system]` warning. It never
  crashes and never falls back to a shell.

## Alternatives considered
- **`systeminformation`:** rich and cross-platform, but it spawns PowerShell/WMI (rule violation, per-call cost) and is
  a large dependency. Rejected.
- **Node `os` + Electron only:** gives memory, CPU count, uptime and `app.getAppMetrics()` (our own processes only). It
  has no system-wide process list, so «Що гальмує?» cannot be answered. Not enough.
- **WMI through COM over koffi:** heavy COM plumbing for data the plain Win32 calls give.

## Consequences
- Positive: no child processes; no idle cost; one FFI layer (koffi) for all Win32 sensing; testable behind a fake
  binding; the privacy limits are enforced in the reader itself.
- Negative: own code for each call (≈ 10 bindings) and a Windows-only implementation (the interface keeps other
  platforms possible, ADR 001). Some protected processes are invisible without elevation (acceptable, stated in the
  tool result).
- Residual risk (M2-12 review): the koffi calls are synchronous FFI on the main thread. A native fault inside one
  cannot be contained (same as ADR 014's desktop sensing), and a process scan blocks main while it runs (measured on
  the dev box: ≈ 13–19 ms of native work for ≈ 340 processes over both passes). Mitigations: concurrent
  `get_top_processes` calls share one sample; the scan yields to the event loop every `PROCESS_YIELD_EVERY` (64) pids;
  the sampling wait is an unref'd timer cancelled by `dispose()` at quit; M2-13 adds a per-tool cooldown for
  `get_top_processes`. If perf or timing shows jank, the reader moves into a `utilityProcess` behind the same
  interface.
- Memory figures are private bytes (commit charge), the measure ADR 007 budgets; they can differ from Task Manager's
  default "Memory" column (private working set), and the tool description says so (M2-13).
- Follow-ups: M3 `SystemMonitor` reactions reuse this reader on their own cadence (2–5 s, SPEC §3), with a perf check.
  `get_active_window` (M3) adds the foreground pid → exe name through the same `OpenProcess` path.

## Results as built (M2, 2026-12-04; plan `docs/plans/2026-11-30-m2.md` M2-12, M2-13)
Status of M2: built, awaiting the live Haiku eval (M2-27) and the owner session (M2-31, «Що гальмує?» on the real
machine).
- **Reader** (`sensors/system.ts` + `system.win32.ts`): kernel32 only (a KnownDLL), handles closed in `finally`.
  `summary()` / `topProcesses(by, limit)` / `diskUsage()` / `networkStatus()` each answer `{ok, value}` or
  `{ok: false, code: 'unavailable'}`; `networkStatus()` never loads the binding. The binding loads on the first call
  that needs it (≈ 13 ms on the dev box); a load failure = unavailable for the session + one `[system]` warning.
- **Bounds:** ≤ `TOP_PROCESSES_MAX` 10 rows from ≤ `PROCESS_SCAN_MAX` 2 048 entries (`truncated` flag beyond);
  names NFC, no Cc / Cf / Zl / Zp, ≤ `PROCESS_NAME_MAX` 64; OS / CPU text ≤ `SYSTEM_TEXT_MAX` 96; `skipped` counts
  denied, exited and reused pids (creation time compared). Dev box unelevated: ≈ 340 processes, ≈ 42 % skipped
  (services) — stated in the tool result.
- **Main-thread cost:** ≈ 13–19 ms of native work per scan, yielding every 64 pids; longest event-loop gap ≈ 11 ms.
  The reader stays in main; the `utilityProcess` move waits for a measured jank (owner session M2-31 is the first
  real-machine use).
- **The per-tool cooldown** named above was built as: each `get_top_processes` order runs at most once per turn (a
  repeat gets the cached result), concurrent calls share one sample, and the turn caps (`BUILTIN_TOOL_TURN_CAPS`: 8
  calls) bound the rest. No time-based cooldown.
- **Into the prompt** (`ai-host/tools.ts`): results are valid JSON inside `dataBlock('tool-result')`; strings are
  NFKC-folded before `JSON.stringify`, and the result fits by dropping whole process rows (`rowsOmitted`), never by
  cutting the block.
- **Idle cost:** none — nothing runs until a tool call; `pnpm perf` idle ×8 264.2–270.9 MB (M2-28).
- **Pending (M2-27 / M2-31):** the live model answering «Що гальмує?» with numbers only from the tool output (mock evals
  `tools-*` pass; live run not done yet).
