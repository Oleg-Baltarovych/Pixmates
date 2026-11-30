<div align="center">

<img src="docs/media/maid.gif" alt="Pixmates: Nyx the maid, idle, walk and happy" width="112">

# Pixmates

**Original pixel-art desktop companions for Windows: a character lives on top of your windows, walks the taskbar
and window edges, reacts to you and to your system, and talks in character through an LLM.**

![Status: in development](https://img.shields.io/badge/status-in%20development-F59E0B)
[![CI](https://github.com/Oleg-Baltarovych/Pixmates/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Oleg-Baltarovych/Pixmates/actions/workflows/ci.yml)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Electron 45](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)
![PixiJS 8](https://img.shields.io/badge/PixiJS-8-E91E63)
![Windows 11](https://img.shields.io/badge/platform-Windows%2011-0078D4)
![License: MIT (code)](https://img.shields.io/badge/license-MIT%20(code)-blue)

</div>

> 🚧 **In development.** M0 (scaffold), M-ART (all 8 characters) and M1 (the behaviour core) are done: the
> character lives on your desktop — walks the taskbar and window tops, sleeps, reacts to the cursor, can be dragged,
> flung and switched from the tray or a radial menu. It does not talk yet (M2). Expect breaking changes until v1.

<p align="center">
  <img src="docs/media/cast.gif" alt="The eight Pixmates characters: idle, walk, happy">
</p>

<p align="center">
  <img src="docs/media/maid-walk.gif" alt="Nyx the maid turns, walks right at the app's real travel speed, turns back and walks home mirrored" width="448">
</p>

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
- ⏳ **Talks in character** — local Ollama, Claude, or any OpenAI-compatible model; replies are structured
  `{say, emotion, action}` so the character acts out what it says, with read-only system tools and a token budget.
- ⏳ **Dev companion** — reacts to Claude Code sessions through local hooks and an MCP server.
- ⏳ **Your own characters** — import character packs; uk and en UI.
- ✅ **Eight original characters** — generated entirely by code, deterministic, reviewed on the real overlay.

## The cast

Eight original characters, four female and four male. They are not fan art and are not based on existing
franchises ([ADR 005](docs/adr/005-original-characters-only.md)). Personas are drafts until M2.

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
    M["windows · tray · hotkeys<br/>character registry · stage controller<br/>(M2+: AI, sensors, storage, local servers)"]
  end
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
  with a sender check.

## Tech stack

| Area | Choice |
| --- | --- |
| Language | TypeScript 6 (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), 6 TS projects |
| App shell | Electron 45 + electron-vite, packaged with electron-builder (NSIS planned) |
| Stage | PixiJS 8 on a transparent, click-through overlay |
| UI | React 19 + CSS Modules (chat bubble, settings), i18next (uk, en) |
| Validation | zod 4 for IPC, character manifests, settings and AI output |
| Storage | electron-store (settings) + built-in `node:sqlite` (character state) |
| AI (M2) | Vercel AI SDK: Anthropic, OpenAI-compatible, Ollama; MCP for the Dev companion |
| Art | Sprites generated by TypeScript in `assets-src/`, own deterministic PNG/GIF encoders |
| Testing | Vitest (core coverage gate ≥ 90 %), Playwright `_electron` smoke planned |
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
  memory, summed over all Electron processes of the packaged build. `pnpm perf` measured every character within
  budget: **0.25–0.57 % CPU, 213–264 MB**.
- **Plans, review, acceptance** — non-trivial work starts as a plan in [`docs/plans/`](docs/plans), then
  implementation, review by the relevant reviewers (code, Electron security, AI, UI, art) and a final QA
  acceptance against the plan's criteria. Decisions are written down in [`docs/adr/`](docs/adr/README.md) and the
  spec ([`docs/SPEC.md`](docs/SPEC.md), Ukrainian).
- **AI-assisted, with specialised agents** — built with Claude Code: ten agents with narrow roles (architect,
  lead developer, test writer, persona designer, five read-only reviewers, QA lead), procedures as skills, and
  hooks that flag core-purity and Electron-hardening violations after each edit. Described in
  [`docs/AI-WORKFLOW.md`](docs/AI-WORKFLOW.md).
- **CI on every PR** — typecheck, 1,000+ tests, lint, format, `pnpm audit`, a Windows packaged build with a layout
  check and a gitleaks scan. pnpm blocks dependency build scripts and versions younger than 3 days.

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 | Scaffold, typed IPC, hardening, CI, perf harness, spikes (overlay, RAM/CPU, SQLite, GPU transparency) | ✅ done |
| M-ART | Palette, rig, 16 animations, all 8 characters, FX atlas, stage loads packs | ✅ done |
| M1 | Behaviour core: state machine, physics, window surfaces, cursor, drag/fling, sleep, tray, radial menu, character switch | ✅ done |
| M2 | AI: 3 providers, `{say, emotion, action}` replies, tools, memory, token budget, evals | ⏳ |
| M3 | Sensors, quiet mode, throttled reactions, Pomodoro, reminders | ⏳ |
| M4 | Dev companion: Claude Code hooks, MCP server, git/CI | ⏳ |
| M5 | Pack import, settings, uk/en | ⏳ |
| M6 | NSIS installer, auto-update, e2e smoke, release | ⏳ |

## Project structure

```
src/
  core/          pure behaviour engine: state machine, physics, surfaces, cursor, sleep, switch, mood
  content/       behaviour numbers, characters (activities, poke reactions), personas
  shared/        zod IPC contracts, pack manifest schema, limits
  main/          windows, tray, hotkeys, character registry, stage controller, storage
  preload/       minimal contextBridge APIs per window
  renderer/      stage (PixiJS), chat and settings (React)
  i18n/          uk, en
assets-src/      rig, palettes, characters and FX as code → resources/characters (generated)
tools/           sprites, lock, compare, showcase, perf
docs/            SPEC, CONTEXT, adr/, plans/, art/, design/
```

## Getting started

Requirements: Windows 11, Node 24+, pnpm 12.

```sh
pnpm install
pnpm dev                  # build sprites, run with HMR
pnpm check                # typecheck → test → lint → format:check
```

<details>
<summary>Flags and other commands</summary>

Flags go after `pnpm dev --`; in PowerShell, quote comma lists:

```powershell
pnpm dev -- --character=pixmates.knight            # pick a character (default: maid)
pnpm dev -- "--art-lineup=maid,goth,kitsune,witch" # up to 4 side by side, cycling animations
pnpm dev -- --compat-mode                          # software rendering, for GPUs that show black instead of transparency
```

Other commands: `pnpm sprites`, `pnpm sprites:compare <id>`, `pnpm showcase`, `pnpm perf`, `pnpm dist:dir`
(unpacked build). In shells that set `ELECTRON_RUN_AS_NODE` (VS Code terminals), unset it before `pnpm dev`.

</details>

## License

The code is MIT-licensed ([LICENSE](LICENSE)). The built-in characters' designs, names, personas and lines,
including their generated sprites, are original works, all rights reserved (see the exception in
[LICENSE](LICENSE)).
