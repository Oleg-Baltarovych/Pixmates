# Pixmates hook sender (ADR 021 section 4). Claude Code runs it per hook event (exec form, see hooks/hooks.json):
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File send.ps1 <event>
# It forwards the hook's stdin bytes, unparsed, to http://127.0.0.1:<port>/hook/<event> with the Bearer token from
# %APPDATA%\Pixmates\claude-code.json, only while that file is valid, its pid is a live Pixmates and hooks are on.
# Contract: never evaluate input, print nothing, always exit 0. Exit 2 or JSON on stdout could block Stop or decide a
# PermissionRequest; this script must never do either. Any failure means: nothing is sent.
# Windows PowerShell 5.1 compatible, ASCII only. Numbers mirror src/content/dev.ts (tests/unit/plugin/scripts.test.ts).

$ErrorActionPreference = 'Stop'

# Connect timeout, then one I/O budget for writing the body and waiting for the answer (PLUGIN_SCRIPT_*_MS).
# Together <= 1.0 s: SessionEnd hooks share a 1.5 s budget a plugin cannot raise.
$ConnectMs = 500
$IoMs = 500
# A larger body is not sent (HOOK_DRAIN_MAX: the listener closes a larger declared body).
$BodyMax = 4194304
# The only paths the listener serves (HOOK_EVENTS); the argument must be one of them, exactly.
$Events = @('session-start', 'permission-request', 'notification', 'stop', 'stop-failure', 'post-tool-use-failure', 'subagent-start', 'subagent-stop', 'session-end')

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

# The hook's stdin as bytes, or $null when it is larger than $BodyMax.
function Read-Body {
  $stdin = [Console]::OpenStandardInput()
  $body = New-Object IO.MemoryStream
  $buffer = New-Object byte[] 65536
  while ($true) {
    $read = $stdin.Read($buffer, 0, $buffer.Length)
    if ($read -le 0) { break }
    if ($body.Length + $read -gt $BodyMax) { return $null }
    $body.Write($buffer, 0, $read)
  }
  # The comma keeps the byte array one value (PowerShell would unroll it).
  return , $body.ToArray()
}

# One POST to 127.0.0.1 only: no proxy, no redirect, no keep-alive; connect within $ConnectMs, then write + answer
# within $IoMs; past either the request is aborted. The answer (204, or 401 for a stale token) is not read.
function Send-Hook($Connection, [string]$HookEvent, [byte[]]$Body) {
  $request = [Net.HttpWebRequest]::Create('http://127.0.0.1:' + $Connection.Port + '/hook/' + $HookEvent)
  $request.Method = 'POST'
  $request.Proxy = $null
  $request.AllowAutoRedirect = $false
  $request.KeepAlive = $false
  $request.ServicePoint.Expect100Continue = $false
  $request.ServicePoint.UseNagleAlgorithm = $false
  $request.ReadWriteTimeout = $IoMs
  $request.ContentType = 'application/json'
  $request.ContentLength = $Body.Length
  $request.Headers['Authorization'] = 'Bearer ' + $Connection.Token
  $connect = $request.BeginGetRequestStream($null, $null)
  if (-not $connect.AsyncWaitHandle.WaitOne($ConnectMs)) { $request.Abort(); return }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $stream = $request.EndGetRequestStream($connect)
  try {
    $stream.Write($Body, 0, $Body.Length)
  } finally {
    $stream.Dispose()
  }
  $left = $IoMs - $clock.ElapsedMilliseconds
  if ($left -le 0) { $request.Abort(); return }
  $answer = $request.BeginGetResponse($null, $null)
  if (-not $answer.AsyncWaitHandle.WaitOne([int]$left)) { $request.Abort(); return }
  $request.EndGetResponse($answer).Close()
}

try {
  if ($args.Count -eq 1 -and $Events -ccontains [string]$args[0]) {
    $hookEvent = [string]$args[0]
    $body = Read-Body
    if ($null -ne $body) {
      $connection = Read-Connection 'hooks'
      if ($null -ne $connection) { Send-Hook $connection $hookEvent $body }
    }
  }
} catch {
  # Pixmates is off, restarting or the file is stale: nothing to deliver, nothing to say.
}
exit 0
