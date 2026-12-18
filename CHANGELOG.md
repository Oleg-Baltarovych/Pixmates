# Changelog

All notable changes to Pixmates are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/Oleg-Baltarovych/Pixmates/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Oleg-Baltarovych/Pixmates/releases/tag/v0.1.0
