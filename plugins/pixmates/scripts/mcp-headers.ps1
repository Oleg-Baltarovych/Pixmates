# Pixmates MCP headersHelper (ADR 021 section 4). Placeholder until M4B-03: no credential.
# Claude Code runs it under cmd.exe on Windows. With no token it prints {} and exits 0:
# a non-zero exit does not skip the server, it only shows up as a failure (M4B-00 finding A).
[Console]::Out.Write('{}')
exit 0
