# Changelog

All notable changes to Pixmates are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2027-01-02

Connect Claude Code to Pixmates with two terminal commands and nothing to paste.

### Added

- **Claude Code plugin `pixmates`:** installs from this repository and brings both the hooks and the MCP server. It
  finds Pixmates' port and token by itself, also after a restart or «Change token». It needs `git` and Windows on
  drive C: (elsewhere use the manual setup).
- **Settings → Dev companion → Connect to Claude Code:** the two install commands with «Copy», the connection status
  and «Check connection».
- With the plugin the character greets a Claude Code session as soon as it starts, not at its first event.

### Changed

- The Dev companion now prefers port 47311. An existing setup keeps its port; settings offer «Use port 47311», which
  the plugin's MCP server needs. The move also makes a new token.
- The manual setup is still there, collapsed under «Manual setup (without the plugin)».

### Upgrading from 0.1.0

- If you pasted the Dev companion configs by hand, remove them before you install the plugin: the
  `http://127.0.0.1:…/hook/…` entries in `~/.claude/settings.json` and in your projects' `.claude/settings.json` and
  `.claude/settings.local.json`, then `claude mcp remove pixmates --scope user`.
- The rest of your settings, chats and memory stay as they are.

### Known limitations

- If Pixmates starts after Claude Code, the plugin's MCP server needs one `/mcp` → `plugin:pixmates:pixmates` →
  Reconnect. Hooks work at once.
- The character still does not hide in fullscreen apps. That is the next milestone.

## [0.1.0] - 2026-12-18

The first public release for Windows 11 (x64).

### Added

- **Desktop companions:** eight original pixel-art characters, one at a time on a transparent, click-through
  overlay. They stand on the taskbar and on the top edges of windows, fall when a window closes, and can be dragged
  and flung.
- **Living behaviour:** idle activities picked by mood and personality, sleep when you are away, reactions to the
  cursor (petting, poking, startle), and a switch animation between characters. Tray icon and a radial menu.
- **Chat in character:** a chat bubble beside the character (`Ctrl+Shift+Space` or the tray) with Claude, a local
  Ollama model or any OpenAI-compatible endpoint. No provider is pre-selected, and nothing leaves your computer
  before you confirm where it goes. Read-only system tools, «explain the copied error» on request, memory facts you
  can see and edit, a daily token budget and a cost meter.
- **Dev companion** (off until you switch it on): reactions to Claude Code hooks, an MCP server that lets the agent
  speak through the character, «why is CI red?» for a GitHub repository, and task handoff to Claude Code.
- **Ukrainian and English** interface: the first run follows the Windows display language, and Settings → General
  switches it live (menus, chat, the character's lines and the AI's reply language).
- **Downloads:** a per-user installer (no administrator rights) and a zip that runs without installing. SHA-256
  checksums are published with every release.
- A one-time welcome that shows how to open the chat and the menu.

### Known limitations

- The character does not hide in fullscreen apps yet (video, games, presentations). Hide it from its menu or the
  tray. Automatic hiding and a quiet mode are planned.

[Unreleased]: https://github.com/Oleg-Baltarovych/Pixmates/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Oleg-Baltarovych/Pixmates/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Oleg-Baltarovych/Pixmates/releases/tag/v0.1.0
