<div align="center">

<img src="docs/media/maid.gif" alt="Pixmates: Nyx the maid, idle, walk and happy" width="112">

# Pixmates

**Original pixel-art desktop companions for Windows: a character lives on top of your windows, walks the taskbar
and window edges, reacts to you and to your system, and talks in character through an LLM.**

[![Release](https://img.shields.io/github/v/release/Oleg-Baltarovych/Pixmates?label=release&color=22C55E)](https://github.com/Oleg-Baltarovych/Pixmates/releases/latest)
![Status: active development](https://img.shields.io/badge/status-active%20development-F59E0B)
[![CI](https://github.com/Oleg-Baltarovych/Pixmates/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Oleg-Baltarovych/Pixmates/actions/workflows/ci.yml)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Electron 45](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)
![PixiJS 8](https://img.shields.io/badge/PixiJS-8-E91E63)
![Windows 11](https://img.shields.io/badge/platform-Windows%2011-0078D4)
![License: MIT (code)](https://img.shields.io/badge/license-MIT%20(code)-blue)

**[Download for Windows](#download)** · [Build from source](#build-from-source)

</div>

> 🚀 **v0.2.0 is out** (December 2026): Claude Code connects through a plugin, with two commands and nothing to paste.
> It joins the living character, the AI chat in character and the Dev companion from v0.1.0. Next: focus tools and
> fullscreen hiding, then an MCP client on the way to v1. Expect changes until v1.

<p align="center">
  <img src="docs/media/cast.gif" alt="The eight Pixmates characters: idle, walk, happy">
</p>

<p align="center">
  <img src="docs/media/maid-walk.gif" alt="Nyx the maid turns, walks right at the app's real travel speed, turns back and walks home mirrored" width="448">
</p>

## At a glance

- **What it is:** a Windows 11 desktop app. A pixel-art character lives on a transparent, click-through overlay on
  top of your windows, reacts to you, chats in character through Claude, a local Ollama model or any
  OpenAI-compatible endpoint, and follows your Claude Code sessions.
- **Who built it:** a solo project by Oleg Baltarovych — product, architecture decisions, art direction, review and
  acceptance. Built AI-assisted with Claude Code through a planned workflow of specialised agents
  ([AI-WORKFLOW](docs/AI-WORKFLOW.md)).
- **In numbers:** 8 original characters generated entirely by code · 6,300+ unit tests · 52 scripted LLM-pipeline evals ·
  22 architecture decision records · idle under 0.6 % CPU and ≈ 270 MB for the whole packaged app · releases with
  SHA-256 checksums and signed build provenance.
- **Stack:** TypeScript (strict) · Electron 45 · PixiJS 8 · React 19 · zod · Vercel AI SDK · MCP · SQLite ·
  Vitest · GitHub Actions.

<p align="center">
  <img src="docs/media/chat-uk.png" alt="The chat bubble beside the character: a Markdown answer with a code block and quick-action chips (Ukrainian interface)" width="330">
  &nbsp;&nbsp;
  <img src="docs/media/notice-ci.png" alt="A notice bubble: the character names the failed CI job and step" width="330">
</p>
<p align="center"><sub>Left: the chat bubble with a Markdown reply (Ukrainian interface). Right: «why is CI red?» —
the failed job and step, named without any model.</sub></p>

## Download

**[Latest release](https://github.com/Oleg-Baltarovych/Pixmates/releases/latest)** · requires Windows 11 x64.
Free, no account, nothing to set up. The interface is in Ukrainian and English: it follows the Windows display
language on first run, and Settings → General switches it at any time. Each
release has two downloads with the same app inside:

| File | What it is |
| --- | --- |
| `Pixmates-Setup-0.2.0.exe` | **Installer (recommended).** Installs for your user only, no administrator rights, adds Start-menu and desktop shortcuts, starts Pixmates when it is done. |
| `Pixmates-0.2.0-win-x64.zip` | **No install.** Right-click the zip → «Видобути все…» / "Extract All…", then run `Pixmates.exe` from the extracted folder. Never run it from inside the zip. |

The version in the file names changes with each release.

### If Windows warns you

Pixmates is not code-signed: a signing certificate costs money every year and this is a free hobby project, so
Windows has no reputation for the files yet. The warnings below are expected; check the file first (see
[Verify the download](#verify-the-download)).

- **Edge** may say the file "isn't commonly downloaded". Hover the download → «…» → «Зберегти» / "Keep", then
  «Показати більше» / "Show more" → «Усе одно зберегти» / "Keep anyway".
- **SmartScreen** shows «Windows захистив ваш ПК» / "Windows protected your PC" when you start it. Click
  «Докладніше» / "More info" → «Виконати однаково» / "Run anyway". It asks once per downloaded file.
- **Smart App Control** (Windows Security → App & browser control), if it is on, blocks unsigned apps and has no
  per-app override: Pixmates cannot run while it is on. Turning it off is a system-wide choice; make it only if you
  are comfortable with that.
- **Antivirus** tools sometimes flag unsigned new apps. Check the hash; if it matches, please report the false
  positive to your antivirus vendor (Microsoft Defender:
  [submit a file](https://www.microsoft.com/wdsi/filesubmission/)) and
  [open an issue](https://github.com/Oleg-Baltarovych/Pixmates/issues).

### Verify the download

Every release lists the SHA-256 of both files in its notes and in `SHA256SUMS.txt`. In PowerShell, in the folder
with the download:

```powershell
Get-FileHash .\Pixmates-Setup-0.2.0.exe -Algorithm SHA256
```

The hash must equal the line for that file in `SHA256SUMS.txt` (letter case does not matter).

The files are also attested: GitHub records that they were built by this repository's release workflow from the
release tag. With the [GitHub CLI](https://cli.github.com/):

```powershell
gh attestation verify .\Pixmates-Setup-0.2.0.exe --repo Oleg-Baltarovych/Pixmates `
  --signer-workflow Oleg-Baltarovych/Pixmates/.github/workflows/release.yml --source-ref refs/tags/v0.2.0
```

Use the tag of the release you downloaded in `--source-ref`.

### First steps

- The character lands on your taskbar. **Right-click it** for its menu: switch the character, settings, hide.
- **`Ctrl+Shift+Space`** opens the chat beside it.
- Pixmates also lives in the **tray** (the up arrow ^ next to the clock): chat, size, layer, show / hide, quit.
- Chat with the AI is optional: pick a provider (Claude, a local Ollama model or any OpenAI-compatible endpoint)
  in settings. Without one, the character still lives and talks with its own lines.
- **Black background instead of a transparent one?** Some GPUs and drivers do that. Start Pixmates with
  `--compat-mode` (software rendering): right-click its shortcut → «Властивості» / "Properties", add
  ` --compat-mode` at the end of «Об'єкт» / "Target" (after the closing quote), → «OK». For the zip, make a shortcut
  first: right-click `Pixmates.exe` → «Показати більше параметрів» / "Show more options" → «Створити ярлик» /
  "Create shortcut".
- **Fullscreen video or games:** the character does not hide in fullscreen yet (planned, see the Roadmap).
  Hide it from its menu or the tray, and show it again the same way.

### Dev companion

Off until you switch it on: Settings → Dev companion → **Hooks** and/or **MCP server**. Then connect Claude Code
one of two ways. Set it up by hand in 0.1.0? [Remove that config](plugins/pixmates/README.md#good-to-know) first, and
press «Використати порт 47311» / "Use port 47311" if settings offer it.

**The plugin (v0.2.0 or later).** Run two commands once, in any terminal:

```text
claude plugin marketplace add Oleg-Baltarovych/pixmates --sparse .claude-plugin plugins
claude plugin install pixmates@pixmates
```

Restart Claude Code; Settings → Dev companion → «Перевірити з'єднання» / "Check connection" shows the status. The
plugin follows Pixmates' port and token by itself, so a new token or a Pixmates restart never needs a paste.

- **Pixmates started after Claude Code?** Hooks work at once; for MCP run `/mcp` → `plugin:pixmates:pixmates` →
  Reconnect once.
- **Installed app only.** The plugin talks to the packaged `Pixmates.exe` (installer or zip), never to a
  development run from source.
- Privacy, cost, port and update details: [plugins/pixmates/README.md](plugins/pixmates/README.md).

**Manual setup (v0.1.0, or when PowerShell scripts are blocked).** Settings → Dev companion → «Ручне
налаштування» / "Manual setup" shows the hooks block for `~/.claude/settings.json` and the `claude mcp add` line
with your token. Paste them again after «Змінити токен» / "Change token".

### Uninstall

- **Installer:** Settings → Apps → Installed apps → Pixmates → «Видалити» / "Uninstall".
- **Zip:** quit Pixmates from the tray and delete the folder.
- Your data stays in `%APPDATA%\Pixmates` (settings, chat history, memory, encrypted API keys), so a reinstall
  keeps it. To remove it, delete that folder by hand. The installer and the zip share it.
- If you set up the Dev companion, also remove it from Claude Code. Plugin: `claude plugin uninstall
  pixmates@pixmates`, then `claude plugin marketplace remove pixmates`. Manual setup: delete the Pixmates hooks
  from `~/.claude/settings.json` and run `claude mcp remove pixmates --scope user`.

## Why

Desktop pets are charming for a day and then become noise: they wander over what you are reading, say the same
three lines and never notice what you are doing. Pixmates aims for a companion you keep running: one character
with a personality, physically aware of your windows, quiet when you focus, useful when you ask, and cheap enough
on CPU and memory that you forget it is there.

## Features

Planned for v1. ✅ done · 🚧 in progress · ⏳ planned.

- ✅ **Lives on your desktop** — one character at a time on a transparent, click-through overlay. It stands on the
  taskbar and on the top edges of your windows, falls when a window closes, and can be dragged and flung.
- ✅ **Behaves like a creature, not a loop** — idle activities picked by mood and personality, sleep when you are
  away, reactions to the cursor (petting, poking, startle), and a walk-off or a puff of smoke when you switch
  characters.
- ⏳ **Notices your system** — CPU, battery and fullscreen; keeps quiet when you focus, with throttled reactions
  so it never nags.
- ⏳ **Helps you focus** — Pomodoro timers and reminders, delivered in character.
- ✅ **Talks in character** (in v0.1.0) — a chat bubble beside the character
  (`Ctrl+Shift+Space` or the tray). Pick Claude Haiku or Opus, a local Ollama model, or any OpenAI-compatible
  endpoint; nothing is pre-selected and nothing leaves the machine before you confirm where it goes. Replies are
  structured `{say, emotion, action}`, so the character thinks, reacts and gestures while it answers. Read-only
  system tools («what is slowing my PC?» reads real process numbers), «explain the copied error» from the clipboard
  only on request, memory facts you can see, edit and undo, a daily token budget and a cost meter in settings.
- ✅ **Dev companion** (in v0.1.0) — the character lives through your Claude Code session. Every part is off until
  you switch it on in settings, which generate the configs for you to paste:
  - **Hooks** — Claude Code posts its events to a loopback listener; the character looks worried when the agent
    needs you, cheers when it is done, sweats when it fails and «calls helpers» for subagents. Pixmates always
    answers an empty `204`, so it can never allow, deny or inject anything.
  - **MCP server** — `say`, `emote` and `notify` let the agent speak through the character (shown as a quote from
    Claude Code, never in the character's voice).
  - **«Why is CI red?»** — pick a repo and the character watches its latest push run through `gh`; on a red run it
    names the failed job and step without any model, and with one explains the log in character.
  - **Handoff** — ask in chat and the character drafts a task card; edit it, press «Передати», and Claude Code takes
    it exactly once through `get_handoff`. A draft made after untrusted data (a CI log) is flagged on both ends.
  - Notices pop up in a small unfocused bubble sized to its text, read time by length.
- ✅ **Claude Code in one click** (in v0.2.0) — a Claude Code plugin from this repository: two commands once, and a new
  token or a Pixmates restart never needs a paste again.
- ✅ **Ukrainian and English** — the first run follows the Windows display language; Settings → General switches it
  live, including the character's lines and the AI's reply language.
- ⏳ **Your own characters** — import character packs and GIFs, with validation.
- ✅ **Eight original characters** — generated entirely by code, deterministic, reviewed on the real overlay.

## The cast

Eight original characters, four female and four male. They are not fan art and are not based on existing
franchises ([ADR 005](docs/adr/005-original-characters-only.md)). Each one speaks in its own voice in Ukrainian
and English (the interface language, switched in Settings), both through the model and through fixed
template lines that work without any AI.

| | | | |
|:-:|:-:|:-:|:-:|
| ![maid](docs/media/maid.gif) | ![kitsune](docs/media/kitsune.gif) | ![goth](docs/media/goth.gif) | ![witch](docs/media/witch.gif) |
| **maid**<br>Demon housekeeper with horns and an apron. A strict perfectionist, secretly caring. | **kitsune**<br>Fox-girl ninja. Hyperactive and boastful. | **goth**<br>All in black, long dark hair, lace choker. Calm and ironic. | **witch**<br>Apprentice witch whose spells don't quite work. Unsure, still learning. |
| ![ronin](docs/media/ronin.gif) | ![coder](docs/media/coder.gif) | ![knight](docs/media/knight.gif) | ![vampire](docs/media/vampire.gif) |
| **ronin**<br>Samurai in black-and-red lacquered armour, dragon menpō. Calm, speaks in aphorisms. | **coder**<br>Night coder, hood always up. Sleepy, dry humour. The Dev companion's lead. | **knight**<br>Full silver plate; the visor drops when he moves. A noble coward. | **vampire**<br>Aristocratic count with a high fan collar. Theatrical, afraid of light themes and mornings. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/cast-dark.png">
  <img alt="The cast in idle, 4× nearest-neighbour" src="docs/media/cast.png">
</picture>

## How it works

```mermaid
flowchart LR
  subgraph Main["Main process (Node)"]
    M["windows · tray · hotkeys<br/>character registry · stage controller<br/>chat turns · tool host · storage · keys<br/>dev companion: 127.0.0.1 hooks + MCP, git/gh runner"]
  end
  W["AI worker<br/>utility process, lazy, unloaded when idle<br/>AI SDK · prompt · providers"]
  M <-- "zod-validated port<br/>(key per turn, tools run in main)" --> W
  subgraph Core["src/core (pure TS)"]
    C["behaviour: state → effects<br/>time and RNG passed in"]
  end
  Content["src/content<br/>numbers, lines, personas"] --> C
  C -- "effects" --> M
  M -- "events" --> C
  M <-- "zod-validated IPC" --> P["Preloads<br/>(contextBridge, minimal API)"]
  P <--> R1["Stage renderer<br/>PixiJS 8"]
  P <--> R2["Chat / settings renderers<br/>React 19"]
  Packs["resources/characters<br/>atlas + manifest"] -- "app:// (registered files only)" --> R1
```

- **Pure core** ([ADR 002](docs/adr/002-pure-behavior-core.md)) — `src/core` has no Electron, Node, DOM or
  timers; time and randomness are inputs, so every behaviour is a replayable, testable function. Main interprets
  the effects it returns. Renderers draw and send input, and never decide behaviour.
- **Content apart from logic** — thresholds, cooldowns, weights and durations live in `src/content`, never as
  magic numbers in the core.
- **Typed IPC** — every message is a zod contract in [`src/shared/ipc.ts`](src/shared/ipc.ts), validated in main
  with a sender check and a per-channel rate limit.
- **AI in its own process** ([ADR 017](docs/adr/017-chat-bubble-and-ai-process.md)) — the AI SDK runs in a lazy
  Electron utility process with a minimal environment, started on the first chat and ended after 10 idle minutes,
  so the idle memory budget is untouched by M2. Keys, the database, the clipboard and every tool call stay in main;
  the worker gets the key only inside one turn's message.
- **Dev companion boundaries** ([ADR 018](docs/adr/018-dev-companion-local-server.md),
  [ADR 019](docs/adr/019-git-ci-runner.md)) — one listener on `127.0.0.1` with an exact `Host` check, any `Origin`
  refused, a bearer token kept in `safeStorage` that never crosses IPC, per-route body caps and rates; hook payload
  text is dropped unread. `git` and `gh` run from one module only: absolute paths, fixed argument builders, no shell,
  hardened git flags (no fsmonitor, hooks or attribute filters, git ≥ 2.42), and a check of the picked repo's `.git`
  before every call.

## Tech stack

| Area | Choice |
| --- | --- |
| Language | TypeScript 6 (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), 6 TS projects |
| App shell | Electron 45 + electron-vite, packaged with electron-builder (NSIS installer + zip) |
| Stage | PixiJS 8 on a transparent, click-through overlay |
| UI | React 19 + CSS Modules (chat bubble, settings), i18next (uk, en) |
| Validation | zod 4 for IPC, character manifests, settings and AI output |
| Storage | electron-store (settings), built-in `node:sqlite` (mood, chat history, memory, usage), API keys in Electron `safeStorage` |
| AI | Vercel AI SDK 7 in a utility process: Anthropic (Haiku / Opus), Ollama, OpenAI-compatible; MCP for the Dev companion (M4) |
| System data | Own Win32 reader over koffi FFI, on demand, no child processes ([ADR 016](docs/adr/016-system-data-reader.md)) |
| Art | Sprites generated by TypeScript in `assets-src/`, own deterministic PNG/GIF encoders |
| Testing | Vitest (core coverage gate ≥ 90 %), `pnpm eval` (YAML cases through the real chat pipeline), Playwright `_electron` smoke planned |
| Quality & security | ESLint, Prettier, `pnpm audit`, gitleaks, SHA-pinned actions, Dependabot |

## Engineering notes

- **Art as code** — no sprite is drawn by hand. One chibi rig (48 × 56 frame, front and three-quarter views,
  16 shared animations) plus per-character masks, colour ramps from one master palette and opt-in parts (visor,
  cloak, collar, tail, mouth mask). `pnpm sprites` uses seeded hashes and integer maths only; each atlas has a
  SHA-256 in [`assets-src/sprites.lock.json`](assets-src/sprites.lock.json), and `pnpm test` fails, naming the
  pack, when one drifts. Rules: [`ART-BIBLE.md`](docs/art/ART-BIBLE.md) · [`RIG.md`](docs/art/RIG.md).
- **Review by eye** — `pnpm sprites:compare <id>` renders before/after sheets against any git ref, on white and
  on dark. An art-director agent gates every change, and the owner signs off on the real overlay. The images in
  this README are built from the packs by `pnpm showcase`, byte-identical on every run.
- **Hardened Electron** — `contextIsolation`, `sandbox`, no `nodeIntegration`, strict CSP, no navigation or
  `window.open`. Pages load from a custom `app://` protocol, not `file://`. Electron fuses are set at build
  (RunAsNode off, no extra file-protocol privileges), and the build fails if dev-only code reaches `out/main`.
- **Untrusted input stays data** — imported packs, window titles, clipboard, hook payloads and MCP results go into
  prompts only as delimited, length-limited data. Built-in AI tools are read-only; tools from user-connected MCP
  servers are off until enabled and need a per-call confirmation. Local servers bind to `127.0.0.1` with token
  auth.
- **Performance budget** ([ADR 007](docs/adr/007-window-strategy.md)) — idle < 2 % CPU and ≤ 280 MB private
  memory, summed over all Electron processes of the packaged build; with the chat open and the AI loaded,
  < 2 % CPU and ≤ 350 MB. `pnpm perf` gates both: idle **0.15–0.57 % CPU, 264–271 MB** for every character, AI
  loaded **318–321 MB**, and back to **252 MB** after the AI process unloads. With the Dev companion on, after the
  first MCP call: ≤ 295 MB (measured **274–289 MB**, CPU ≤ 0.45 %).
- **Pipeline evals in CI** — `pnpm eval` runs 52 YAML cases (all 8 characters, uk and en: tool use with numbers only
  from tool output, clipboard, CI-log and prompt injection, handoff drafts, memory, budget, language) through the real chat pipeline in
  plain Node. In CI the model is a scripted mock, on purpose: free, fast and deterministic. That tests the code around
  the model (which tools it is offered, how untrusted data is delimited, limits, fallbacks), not the quality of a real
  model's answers, which has not been measured yet. Most of the same cases can run live on Haiku or Ollama behind an explicit
  `--live` flag and a spend cap. Estimated cost on Haiku: roughly $0.0005–0.001 per message, calculated from list
  prices, not measured. <!-- M2-27: replace with the measured $/message and cache hit -->
- **The model is not trusted either** — replies are validated against the character's emotions and actions (a bad
  one falls back, never crashes), tool calls are re-checked in main against the turn's offered tools, argument
  schemas, a pure policy function and per-turn caps, and after untrusted content enters a turn the
  `remember_fact` tool is withdrawn.
- **Plans, review, acceptance** — non-trivial work starts as a plan in [`docs/plans/`](docs/plans), then
  implementation, review by the relevant reviewers (code, Electron security, AI, UI, art) and a final QA
  acceptance against the plan's criteria. Decisions are written down in [`docs/adr/`](docs/adr/README.md) and the
  spec ([`docs/SPEC.md`](docs/SPEC.md), Ukrainian).
- **AI-assisted, with specialised agents** — built with Claude Code: ten agents with narrow roles (architect,
  lead developer, test writer, persona designer, five read-only reviewers, QA lead), procedures as skills, and
  hooks that flag core-purity and Electron-hardening violations after each edit. Described in
  [`docs/AI-WORKFLOW.md`](docs/AI-WORKFLOW.md).
- **CI on every PR** — typecheck, 6,300+ tests, lint, format, `pnpm audit`, a Windows packaged build with a layout
  check and a gitleaks scan. pnpm blocks dependency build scripts and versions younger than 3 days.

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 | Scaffold, typed IPC, hardening, CI, perf harness, spikes (overlay, RAM/CPU, SQLite, GPU transparency) | ✅ done |
| M-ART | Palette, rig, 16 animations, all 8 characters, FX atlas, stage loads packs | ✅ done |
| M1 | Behaviour core: state machine, physics, window surfaces, cursor, drag/fling, sleep, tray, radial menu, character switch | ✅ done |
| M2 | AI: 3 providers, `{say, emotion, action}` replies, tools, memory, token budget, scripted evals | ✅ in v0.1.0 |
| M4 | Dev companion: Claude Code hooks, MCP server, git/CI, «why is CI red?», handoff to Claude Code | ✅ in v0.1.0 |
| M-DIST | Downloadable builds: per-user installer + zip, tag → draft GitHub Release with SHA-256 and provenance, first-run welcome, uk / en switch | ✅ v0.1.0 released |
| M4b | Claude Code in one click: a plugin and marketplace in this repo, connection file, «check connection» | ✅ in v0.2.0 |
| M3 | Sensors, fullscreen hiding, quiet mode, throttled reactions, Pomodoro, reminders | ⏳ |
| M-MCP | MCP client: connect your own MCP servers, per-call confirmations, morning brief | ⏳ |
| M5 | Character pack and GIF import | ⏳ |
| M6 | Auto-update, autolaunch, code signing (if free), e2e smoke, arm64 | ⏳ |

## Project structure

```
src/
  core/          pure behaviour engine: state machine, physics, surfaces, cursor, sleep, switch, mood
  content/       behaviour numbers, characters (activities, poke reactions), personas
  shared/        zod IPC contracts, AI worker port, reply schema, pack manifest schema, limits
  main/          windows, tray, hotkeys, character registry, stage controller, storage, chat, AI host
  main/ai/       AI worker (utility process): providers, prompt, turn runner
  main/companion/ Dev companion: loopback listener, hooks, MCP server, git/gh runner, CI watcher, handoffs
  preload/       minimal contextBridge APIs per window
  renderer/      stage (PixiJS), chat and settings (React)
  i18n/          uk, en
assets-src/      rig, palettes, characters and FX as code → resources/characters (generated)
tools/           sprites, lock, compare, showcase, perf, eval
evals/           eval cases (YAML)
docs/            SPEC, CONTEXT, adr/, plans/, art/, design/
```

## Build from source

Requirements: Windows 11, Node 24+, pnpm 12.

```sh
pnpm install
pnpm dev                  # build sprites, run with HMR
pnpm check                # typecheck → test → lint → format:check
pnpm dist                 # installer + zip into release/ (unsigned)
```

<details>
<summary>Flags and other commands</summary>

Flags go after `pnpm dev --`; in PowerShell, quote comma lists:

```powershell
pnpm dev -- --character=pixmates.knight            # pick a character (default: maid)
pnpm dev -- "--art-lineup=maid,goth,kitsune,witch" # up to 4 side by side, cycling animations
pnpm dev -- --compat-mode                          # software rendering, for GPUs that show black instead of transparency
```

Other commands: `pnpm sprites`, `pnpm sprites:compare <id>`, `pnpm showcase`, `pnpm perf`, `pnpm eval`, `pnpm dist:dir`
(unpacked build). In shells that set `ELECTRON_RUN_AS_NODE` (VS Code terminals), unset it before `pnpm dev`.

</details>

## License

The code is MIT-licensed ([LICENSE](LICENSE)). The built-in characters' designs, names, personas and lines,
including their generated sprites, are original works, all rights reserved (see the exception in
[LICENSE](LICENSE)).
