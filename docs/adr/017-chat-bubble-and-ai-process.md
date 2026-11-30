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
