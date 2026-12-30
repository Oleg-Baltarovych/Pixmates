# Architecture Decision Records

| # | Title | Status |
|---|---|---|
| 001 | [Electron, Windows-only v1](001-electron-windows-only.md) | Accepted |
| 002 | [Pure deterministic behavior core](002-pure-behavior-core.md) | Accepted |
| 003 | [LLM layer on Vercel AI SDK, character-first output](003-llm-layer-ai-sdk.md) | Accepted |
| 004 | [Built-in characters from a modular pixel rig, art by code](004-modular-pixel-rig.md) | Accepted |
| 005 | [Original characters only in the distribution](005-original-characters-only.md) | Accepted |
| 006 | [Dev companion: local hooks endpoint + MCP server](006-dev-companion.md) | Accepted |
| 007 | [Window strategy: stage overlay (A); RAM budget ≤ 280 MB private](007-window-strategy.md) | Accepted |
| 008 | [SQLite driver: `node:sqlite` behind `storage/db.ts`](008-sqlite-driver.md) | Accepted |
| 009 | [Character frame 48 px, style «anime soft»](009-art-frame-and-style.md) | Accepted (restored in full by 012) |
| 010 | [Rig views: front + three-quarter (3/4) for travel](010-rig-views-front-and-three-quarter.md) | Accepted (D-16); own numbers hold (011's revision void) |
| 011 | [Adult proportions for all built-in characters, frame 56 × 72](011-adult-proportions.md) | Superseded by 012 (D-20) |
| 012 | [Return to chibi 48 × 56 with a stern-look face option and a mouth-mask slot](012-return-to-chibi-stern-look.md) | Accepted (D-20, owner 2026-11-25) |
| 013 | [MCP client: user-connected tools for the in-character agent](013-mcp-client.md) | Accepted (D-24, 2026-11-28) |
| 014 | [Desktop window sensing: own Win32 calls over koffi FFI, not `get-windows`](014-desktop-window-sensing.md) | Accepted (2026-11-28; spike S4 confirms); Implemented (M1, 2026-11-30) |
| 015 | [Radial menu: a lazy transparent React window, not Pixi on the stage](015-radial-menu-window.md) | Accepted (2026-11-28); Implemented (M1, 2026-11-30) |
| 016 | [System data for AI tools: own Win32 reader over koffi, not `systeminformation`](016-system-data-reader.md) | Accepted (D-42, 2026-12-01); Built (M2, 2026-12-04; live eval pending) |
| 017 | [Chat bubble window lifecycle and a lazy, unloadable AI process](017-chat-bubble-and-ai-process.md) | Accepted (D-41, D-42, 2026-12-01); Built (M2, 2026-12-04; live eval pending) |
| 018 | [Dev companion local server: one loopback listener, Claude Code HTTP hooks, stateless MCP, one token](018-dev-companion-local-server.md) | Accepted (D-50, 2026-12-04); Built (M4, 2026-12-09; owner session M4-25 pending) |
| 019 | [Git / CI awareness: a fixed-argv `git`/`gh` runner and a pure CI tracker](019-git-ci-runner.md) | Accepted (D-50, 2026-12-04); Built (M4, 2026-12-09; owner session M4-25 pending) |
| 020 | [Distribution: unsigned NSIS installer + zip, released from a tag as a draft](020-distribution.md) | Accepted (D-56, 2026-12-10) |
| 021 | [One-click Claude Code connection: a `pixmates` plugin that reads a per-start connection file](021-claude-code-plugin.md) | Accepted (D-57, 2026-12-10; D-62); Built (M4b, 2026-12-30; ships with 0.2.0); amends 018 |
| 022 | [MCP client process and stdio launcher: a lazy `mcp-host` utility process in a Job Object, own launcher](022-mcp-client-process-and-launcher.md) | Proposed (2026-12-10); amends 013, 017, 019 |
