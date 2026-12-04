# 017. Chat bubble window lifecycle and a lazy, unloadable AI process

- Status: Accepted (owner, 2026-12-01, D-41, D-42)
- Date: 2026-12-01
- SPEC: §1 (budget), §3.1 (chat window), §3.3, §6.1, §11; ADR 003, 007, 015; plan `docs/plans/2026-11-30-m2.md` (F3, F4, F8, M2-18…M2-20)

## Context
- **RAM.** After M1 the idle sum is 266–276 MB against the 280 MB budget (ADR 007). That leaves 4–14 MB of headroom.
  The AI SDK, three provider packages, prompt and tool code and their zod schemas must not live in the idle process
  set.
- **Chat window.** SPEC §3.1 said the chat window is "created lazily and hidden on close". A hidden window keeps its
  renderer process, so after the first chat the app would stay over budget for the rest of the session.
- **Bubble.** UI-GUIDE §3 draws the chat as a bubble beside the character (440 wide, with a stepped tail pointing at
  it). The stage draws no UI text and loads no fonts (ADR 015).
- **Unloading.** The owner wants the 280 MB budget to hold at idle with the chat closed. The "AI loaded" state gets its
  own measured budget, and the AI code is unloaded after a long chat-idle period (D-41). Modules loaded into the main
  process (`import()`) cannot be unloaded, because Node keeps the module cache and its heap. Only ending a process
  frees that memory.
- **Build check.** `tools/check-build.ts` fails on any file in `out/main` other than `index.js`.

## Decision
### 1. Chat window = the bubble
- The `chat` role is a transparent, frameless, **focusable** window, created on first open. It is placed beside the
  character's shown frame and clamped to the work area. The tail and the side flip with the character (`side` in
  `chat:state`). React + CSS Modules + bundled fonts, hardened via `windows/secure.ts`.
- **Close = hide.** Main destroys the hidden window after `CHAT_KEEP_HIDDEN_MS` (`src/content/ai.ts`). History is in
  SQLite, so reopening rebuilds the view.
- A drag or landing moves the window to the new rest spot.
- `--compat-mode` (black transparency on some GPUs) gets an opaque bubble without the tail.
- There is no separate speech-bubble window and no Pixi text. Proactive lines without an open chat come with their
  first trigger (M3/M4) and reuse this window.

### 2. AI runs in a lazy Electron utility process
- The AI layer (`src/main/ai/`: service, providers, prompt, tool *declarations*) is a separate main-build entry,
  `out/main/ai-worker.js`.
- Main starts it with `utilityProcess.fork` (after `app` ready) on the first chat open or chip:
  - `serviceName: 'Pixmates AI'`;
  - `stdio: 'pipe'`;
  - a minimal explicit `env`, never the full `process.env` (the API default).
- Main talks to it over `parentPort` / `MessagePortMain` with zod-validated messages, both directions:
  - main → worker: `turn{…, key}` and `abort`;
  - worker → main: `delta`, `emotion`, `tool-call`, `usage`, `done`, `error`.
- **Effects stay in main:** secrets (`safeStorage`), the DB, the clipboard, the Win32 reader (ADR 016) and core events.
  - A tool's `execute` in the worker is a proxy: it sends `tool-call{id, name, args}` and main runs the tool, validates
    the args and returns the capped result.
  - The key is decrypted in main and sent with each turn. The worker never stores it and never logs it.
- **Unload.** After `AI_UNLOAD_IDLE_MS` (`src/content/ai.ts`) with no turn and the chat window gone, main ends the
  worker (`kill()`). The next chat open starts it again (cold-start latency measured in M2-20). It is also ended at
  quit and restarted at most `AI_WORKER_RESTARTS` times per 10 min after a crash.
- **Budgets** (SPEC §1, D-41): **idle** = no chat window and no AI worker: CPU < 2 %, private sum ≤ 280 MB, as today.
  **AI loaded** = worker alive (chat open or within `AI_UNLOAD_IDLE_MS`): its own budget, set from the M2-20
  measurement and recorded in SPEC §1 (`pnpm perf --perf-ai-load`).

### 3. Build check allow-list
`tools/check-build.ts` accepts exactly `out/main/index.js` and `out/main/ai-worker.js` (+ their shared chunks, named
and listed). The dev-marker scan covers every allowed file. Any other file still fails the build.

## Alternatives considered
- **Lazy `import()` in main:** the simplest option, with no IPC hop. But the loaded modules can never be freed, so the
  AI state would stay over the idle budget until quit. Rejected by D-41 (unload).
- **AI in the chat renderer:** the renderer is sandboxed and untrusted, and keys and tools must not live there.
  Rejected.
- **A hidden chat window kept warm:** fast reopen, but a resident renderer at idle. Rejected.
- **A separate speech-bubble window + chat window:** two windows for one UI-GUIDE component. Not needed until
  proactive lines exist.

## Consequences
- Positive:
  - the idle budget is unchanged by M2;
  - the AI code is isolated from main (a provider crash or a heap blow-up cannot take main down);
  - the worker is Electron-free behind its ports, so `tools/eval.ts` runs the same code in plain Node;
  - the unload is real.
- Negative:
  - one more process while the AI is in use (Node baseline, measured);
  - a message hop per tool call and per stream chunk (coalesced ≤ 20 Hz);
  - a cold start on the first chat after an unload;
  - a second main entry in the build.
- Follow-ups:
  - M2-02 checks that the utility process loads from asar in the packaged build;
  - M2-20 measures the AI-loaded budget and the cold start;
  - M-MCP clients and stdio servers (ADR 013) attach to the same worker lifecycle (servers stop with it).

## Results as built (M2, 2026-12-04; plan `docs/plans/2026-11-30-m2.md`)
Status of M2: built, awaiting the live Haiku eval (M2-27) and the owner session (M2-31).

**Bubble (§1).** `chat/controller.ts` + `chat/placement.ts` (`CHAT_BUBBLE` in `content/chat.ts`). Close hides; main
destroys the window after `CHAT_KEEP_HIDDEN_MS` (2 min). `--compat-mode` → opaque window, no tail (`chat:state.opaque`).
The core owns the body during a chat (`chat` behaviour, `PRIORITY.chat` 62; `EndChat{hidden | switch | away}`). Opens
by `Control+Shift+Space` and the tray («Чат», «Поясни скопійоване»); the radial item is deferred (D-45).

**Worker lifecycle (§2).** `ai-host/worker-lifecycle.ts` `createAiWorker` on `ai-host/start-worker.ts`:
- lazy fork on the first need; `aiWorkerEnv` = `SystemRoot` only; stdio drained;
- holds `turn` / `window` / `probe:<id>`; posts wait for `ready` (queue ≤ `AI_WORKER_QUEUE_MAX` 32);
- no `ready` in `AI_WORKER_READY_TIMEOUT_MS` (15 s) or an abort the worker never confirms (`MAIN_DEADLINE_GRACE_MS`
  5 s) → recycle; restart cap `AI_WORKER_RESTARTS` = 3 losses per 10 min;
- unload: `kill()` after `AI_UNLOAD_IDLE_MS` (10 min) with no hold; also at quit.

**Port as built** (`shared/ai-worker.ts`, chunk `chunks/ai-contract.js`, strict zod on both sides, bounded by
`AI_WORKER_LIMITS`). main → worker: `turn{…, key?}`, `abort`, `tool-result`, `probe`; worker → main: `ready`,
`step-start`, `emotion`, `delta`, `tool-call{step}`, `usage{step}`, `done{reply}`, `stopped{code, retryAfterS?}`,
`probe-result`, `error{code}` (a code only, never SDK text). The key is taken once per turn (`takeKey`) and dropped at
take or turn end (best effort: JS strings cannot be wiped). Main never posts a message it has not re-parsed. Stream
pushes to the bubble are coalesced to `STREAM_COALESCE_HZ` = 15/s (not 20 Hz as written above).

**Tool host (effects in main).** `ai-host/tools.ts` `createToolHost`: the worker's `execute` is a proxy; main checks
turn id → unseen call id → step order → tool offered this turn → args re-parsed (`shared/tools.ts`) → core
`decideToolCall` on main's own taint snapshot → `BUILTIN_TOOL_TURN_CAPS` (8 calls, 2 `remember_fact`). System results
go into prompts only as `dataBlock('tool-result')` (ADR 016 reader). Every started step without `usage` is charged its
`turnEstimate` share; the daily budget is checked before every call for every provider.

**Prompt layout** (`main/ai/prompt.ts`, pure; worker side `model-prompt.ts`):
- `instructions` (one cache breakpoint, `cacheControl: ephemeral`): role → reply format (emotions / actions derived
  from content) → format, fact and data-block rules → persona + `speech[locale]` → reply language. Byte-stable per
  conversation (no turn data); tools in fixed `BUILTIN_TOOLS` order;
- history: ≤ `HISTORY_ROWS_MAX` 63 rows and ≤ `HISTORY_MAX_TOKENS` 3 000; tainted assistant rows as
  `dataBlock('history')`;
- user message: `[App context]` (weekday, time, day part, mood word) → memory block (≤ 7 facts) → clipboard block
  (only from «explain») → typed text. Narrowing tools after taint misses the cache for that step (accepted).

**Eval harness.** `pnpm eval` runs the same `ChatTurns` → port → worker loop → `buildModel` code in plain Node (the
Electron-free worker is what makes this possible), with a scripted mock model (CI) or a live model behind `--live`.
41 cases, all 8 characters, uk + en; mock 41/41 green in CI.

**Perf** (packaged, M2-20 / M2-28; SPEC §1):
- idle ×8 (no bubble, no worker): 264.2–270.9 MB, CPU ≤ 0.57 % — idle budget unchanged by M2, as intended;
- AI loaded (bubble open, worker loaded): maid 317.7 / kitsune 320.6 MB, CPU ≤ 0.63 % — budget ≤ 350 MB (D-46);
  worker 40–44 MB private, bubble renderer ≈ 35 MB;
- cold start (fork → ready → 3 models built) median 186–264 ms, bubble first show 114–270 ms: no «waking up» state
  needed;
- unload: after `AI_UNLOAD_IDLE_MS` the worker is gone, 4 processes, 251.6 MB;
- the gpu-process drops (≈ 132 → 93 MB) once the bubble window has existed and stays down after it is destroyed (cause
  not proven); compat mode CPU budget < 3 % (D-48).

**Build check (§3).** `out/main` = `index.js`, `ai-worker.js`, `chunks/ai-contract.js` (`MAIN_BUNDLE_FILES`); an AI
SDK import outside `ai-worker.js` fails the build. No string model ids: the worker's first module installs a refusing
`AI_SDK_DEFAULT_PROVIDER`, and ESLint bans the gateway (ADR 003 addendum).

**Measured cost — PENDING M2-27 (live Haiku eval, owner approval):**
- cost per message (Haiku 5.5, typical turn): **TBD** $;
- cache hit rate on the stable prefix (`cacheRead` / input, turns ≥ 2): **TBD** %;
- measured stable prefix tokens (replaces `STABLE_PREFIX_TOKENS_EST` 1 500, an estimate): **TBD**.
