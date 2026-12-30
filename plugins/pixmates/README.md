# Pixmates plugin for Claude Code

Connects Claude Code to the [Pixmates](https://github.com/Oleg-Baltarovych/Pixmates) Dev companion on the same
Windows PC: your desktop character reacts to your Claude Code sessions, and Claude Code can use the Pixmates MCP
tools (`say`, `emote`, `notify`, `get_handoff`). Nothing to paste: the plugin follows Pixmates' port and token by
itself, also after «Змінити токен» / "Change token" or a Pixmates restart.

Needs Pixmates **0.2.0** or later (Windows 11), `git` (the marketplace is a git repo) and Windows PowerShell 5.1
(built into Windows). Tested with Claude Code 2.1.355.

## Install

Used the manual setup before? Remove it first (see [Good to know](#good-to-know)).

1. In Pixmates: Settings → Dev companion → switch on **Hooks** and/or **MCP server**.
2. In a terminal, run the two commands settings show (once):

   ```text
   claude plugin marketplace add Oleg-Baltarovych/pixmates --sparse .claude-plugin plugins
   claude plugin install pixmates@pixmates
   ```

   `--sparse` checks out only the plugin folders (≈ 0.6 MB), not the whole app repo.
   The install warns that "a hook may approve or rewrite every tool call". Claude Code says this about any script on
   `PermissionRequest`, because it cannot check what the script does. This one only tells Pixmates that Claude is
   waiting: it prints nothing and always exits 0, so it cannot approve or change a call.

3. Restart Claude Code. Settings → Dev companion → «Перевірити з'єднання» / "Check connection" shows the status.

`claude plugin install pixmates --marketplace Oleg-Baltarovych/pixmates` does both steps in one command, but it clones
the whole repo (≈ 19 MB).

## Privacy: what it sends, and where

- **Only to `127.0.0.1`** (your own PC), to the port Pixmates listens on. Never to the internet; no proxy, no
  redirects.
- **Hooks** — on 9 Claude Code events (`SessionStart`, `PermissionRequest`, `Notification`, `Stop`, `StopFailure`,
  `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `SessionEnd`) `scripts/send.ps1` forwards the hook's JSON
  as it is. Pixmates keeps only the event kind, a session slot in memory, a few enum fields and capped tool / agent
  names. Prompts, messages, file paths and tool input are dropped unread, never stored, logged or sent to a model.
  Pixmates always answers an empty `204`, so the plugin can never allow, deny or change anything in Claude Code: the
  script prints nothing and always exits 0.
- **MCP** — Claude Code connects to `http://127.0.0.1:47311/mcp`. `scripts/mcp-headers.ps1` gives it the bearer
  token, only when the running Pixmates listens on that very port.
- **Where the token lives** — Pixmates writes `%APPDATA%\Pixmates\claude-code.json` (port, a token made fresh at
  every Pixmates start, its process id, which features are on) while the Dev companion listens, and deletes it when
  it stops (if Windows refuses the delete, it overwrites the file with one that holds no token; a file left by a Windows
  shutdown is ignored and removed at the next start). The scripts read it
  on every event and send nothing when it is missing, invalid or stale: its process id must belong to a running
  `Pixmates.exe`. So the plugin talks only to the installed app, not to a development run (`electron.exe`). The file
  never holds the token you copy for the manual setup.

## Cost

- No money: nothing here calls a model. Hooks use no tokens. With the MCP server on, its four tool definitions and any
  tool calls count toward your normal Claude Code usage.
- One short Windows PowerShell process per hook event (≈ 0.2 s of CPU, about three per turn). Six events run in the
  background. `Stop`, `StopFailure` and `SessionEnd` wait for it: ≈ 0.35 s each, at most 1 s when Pixmates was closed
  without cleaning up.

## Good to know

- **Pixmates started after Claude Code?** Hooks work at once. MCP shows `plugin:pixmates:pixmates` as failed: run
  `/mcp` → `plugin:pixmates:pixmates` → Reconnect once (or `/mcp reconnect all`).
- **Port 47311 taken on your PC?** Pixmates settings say so and show its port. Set a user environment variable
  `PIXMATES_MCP_PORT` to that port and restart Claude Code. Hooks follow any port without it.
- **Windows not on drive C:?** The plugin starts PowerShell by its full path, `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
  so that a file with the same name in a project folder can never run instead. On another drive use the manual setup.
- **A `%` in your user folder name?** Claude Code runs the token helper through `cmd.exe`, which expands `%NAME%`
  in the plugin path when such a variable exists. Then the helper does not start and MCP gets no token (hooks are not
  affected). Only something that already runs as you can set such a variable, so this gives nobody new access; use the
  manual setup if it happens.
- **Plugin and manual config both set up?** Events can arrive twice; settings show «both». A manual `pixmates` MCP
  entry with the same URL also hides the plugin's server. Remove the manual config (next point).
- **"Stop hook failed … ECONNREFUSED 127.0.0.1"?** That is a leftover manual hook on an old port, not the plugin.
  Delete the `http://127.0.0.1:…/hook/…` entries from `~/.claude/settings.json` and from `.claude/settings.json` and
  `.claude/settings.local.json` in your projects. For MCP run `claude mcp remove pixmates --scope user`.
- **Group Policy or antivirus blocks PowerShell scripts** (`-ExecutionPolicy Bypass`), or an admin allows only
  managed hooks: use the manual setup instead. Pixmates settings → Dev companion → «Ручне налаштування» / "Manual
  setup" has the hooks block and the `claude mcp add` line.

## Update

```text
claude plugin marketplace update pixmates
claude plugin update pixmates@pixmates
```

The plugin version follows the Pixmates version. Auto-update is off for this marketplace unless you switch it on
in `/plugin`.

## Uninstall

```text
claude plugin uninstall pixmates@pixmates
claude plugin marketplace remove pixmates
```

After this no Pixmates hook runs and Claude Code lists no `plugin:pixmates:pixmates` MCP server. Claude Code keeps a copy of the
plugin files in `~/.claude/plugins/cache/` for at least 14 days and then removes it; the copy does nothing.
Pixmates deletes `%APPDATA%\Pixmates\claude-code.json` itself when the Dev companion stops.

## License

MIT, like Pixmates.
