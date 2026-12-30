# Pixmates MCP headersHelper (ADR 021 section 4). Claude Code runs the line in .mcp.json at each (re)connect and after
# a 401 / 403 on a tool call; on Windows under cmd.exe (M4B-00 finding B):
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<plugin root>/scripts/mcp-headers.ps1"
# It prints {"Authorization":"Bearer <token>"} only when %APPDATA%\Pixmates\claude-code.json is valid, its pid is a
# live Pixmates, mcp is on and CLAUDE_CODE_MCP_SERVER_URL is http://127.0.0.1 on the file's port (a process squatting
# the plugin port while Pixmates is off never gets a token). Otherwise it prints {}. It always exits 0: a non-zero exit does not skip
# the server, it only shows up as a failure (M4B-00 finding A). It never logs; the token goes to stdout only.
# Windows PowerShell 5.1 compatible, ASCII only (tests/unit/plugin/scripts.test.ts).

$ErrorActionPreference = 'Stop'

# >>> connection file v1 (same text in send.ps1 and mcp-headers.ps1; tests/unit/plugin/scripts.test.ts)
# The file is untrusted: read capped, matched whole against the exact text main writes (shared/claude-code.ts,
# serializeConnectionFile: compact JSON, keys in contract order), never parsed as JSON.
$FileDir = 'Pixmates'
$FileName = 'claude-code.json'
$FileMax = 4096
$FilePattern = '^\{"v":1,"port":([1-9][0-9]{0,4}),"token":"([A-Za-z0-9_-]{43})","pid":([1-9][0-9]{0,9}),"hooks":(true|false),"mcp":(true|false)\}\z'
# The process that writes the file: the installed app's Pixmates.exe.
$ProcessName = 'Pixmates'

# @{ Port; Token } when the file is valid, its pid is a live Pixmates and $Feature ('hooks' or 'mcp') is on; else $null.
# Throws when the file cannot be read (missing, locked): callers treat that as $null.
function Read-Connection([string]$Feature) {
  $base = [Environment]::GetEnvironmentVariable('APPDATA')
  if ([string]::IsNullOrEmpty($base) -or -not [IO.Path]::IsPathRooted($base)) { return $null }
  $path = [IO.Path]::Combine($base, $FileDir, $FileName)
  # Shared for read, write and delete: Pixmates replaces the file by rename at any moment, and must never fail.
  $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
  $buffer = New-Object byte[] ($FileMax + 1)
  $count = 0
  try {
    while ($count -lt $buffer.Length) {
      $read = $stream.Read($buffer, $count, $buffer.Length - $count)
      if ($read -le 0) { break }
      $count += $read
    }
  } finally {
    $stream.Dispose()
  }
  if ($count -gt $FileMax) { return $null }
  # Any byte outside ASCII decodes to '?', which the pattern refuses.
  $match = [regex]::Match([Text.Encoding]::ASCII.GetString($buffer, 0, $count), $FilePattern)
  if (-not $match.Success) { return $null }
  $port = [int]$match.Groups[1].Value
  $filePid = [long]$match.Groups[3].Value
  $on = @{ hooks = $match.Groups[4].Value; mcp = $match.Groups[5].Value }
  if ($port -gt 65535 -or $filePid -gt [int]::MaxValue -or $on[$Feature] -cne 'true') { return $null }
  # Liveness: a file left by a crashed Pixmates names a dead pid, or one Windows has since given to another process.
  # Only a live process named Pixmates (Pixmates.exe, the installed app) counts; a dev run (electron.exe) never does.
  try {
    $process = [Diagnostics.Process]::GetProcessById([int]$filePid)
    try {
      $name = $process.ProcessName
    } finally {
      $process.Dispose()
    }
  } catch {
    return $null
  }
  if ($name -ne $ProcessName) { return $null }
  return @{ Port = $port; Token = $match.Groups[2].Value }
}
# <<< connection file v1

# Whether Claude Code is connecting to http://127.0.0.1:$Port (the URL is parsed as a [Uri]; only scheme, host and
# port are used).
function Test-ServerUrl([int]$Port) {
  $text = [Environment]::GetEnvironmentVariable('CLAUDE_CODE_MCP_SERVER_URL')
  if ([string]::IsNullOrEmpty($text)) { return $false }
  $uri = $null
  if (-not [Uri]::TryCreate($text, [UriKind]::Absolute, [ref]$uri)) { return $false }
  return ($uri.Scheme -ceq 'http' -and $uri.Host -ceq '127.0.0.1' -and $uri.Port -eq $Port)
}

$header = '{}'
try {
  $connection = Read-Connection 'mcp'
  if ($null -ne $connection -and (Test-ServerUrl $connection.Port)) {
    # The token matched [A-Za-z0-9_-]{43}: nothing in it can end the JSON string.
    $header = '{"Authorization":"Bearer ' + $connection.Token + '"}'
  }
} catch {
  $header = '{}'
}
try {
  [Console]::Out.Write($header)
} catch {
  # Claude Code went away; nothing else to do.
}
exit 0
