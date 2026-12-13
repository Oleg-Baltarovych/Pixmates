<#
.SYNOPSIS
  Checks the packaged Pixmates build after `pnpm dist` (M-DIST MD-02; plan docs/plans/2026-12-10-m-dist.md criteria
  1-3, ADR 020). Shared by CI `build` and the release workflow.

.DESCRIPTION
  1. Artifacts: Pixmates-Setup-<v>.exe (+ its .blockmap) and Pixmates-<v>-win-x64.zip exist; size gates (plan
     section MD-00 fix 2: measured + 10 %).
  2. Layout: exe, app.asar, the default pack, FX atlas; only pixmates.* packs, as folders. Run on win-unpacked, the
     extracted zip and the installed folder; app.asar has the same SHA-256 in all three.
  3. Fuses. Static: the fuse wire in Pixmates.exe (after sentinel dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX: version byte,
     length byte, one byte per fuse) must hold every value electron-builder.yml `electronFuses` sets, on win-unpacked,
     the zip and the installed exe (indexes = @electron/fuses 1.8.0 FuseV1Options). Behavioural, on the extracted zip
     (each probe was checked to fail on a copy with that fuse flipped back on):
     - RunAsNode off: with ELECTRON_RUN_AS_NODE=1 the exe does not evaluate -e and starts the app instead;
     - EnableNodeCliInspectArguments off: `--inspect=127.0.0.1:<free port>` never prints "Debugger listening on" and
       the port is never in Listen (the app's own launch guard then exits 1; that exit alone proves nothing);
     - EnableNodeOptionsEnvironmentVariable off: NODE_OPTIONS=--require <probe.js> with ELECTRON_ENABLE_LOGGING=1
       never runs the probe, and Electron logs "NODE_OPTIONS ignored due to disabled nodeOptions fuse" (required),
       never "Most NODE_OPTIONs are not supported" (the fuse-on line);
     - EnableEmbeddedAsarIntegrityValidation on: a copy whose app.asar has one byte flipped inside package.json's body
       (header untouched, JSON still valid) exits non-zero and never writes pixmates.db.
  4. Smoke (criterion 3) on the extracted zip and the installed app: --user-data-dir with spaces + Cyrillic; alive at
     25 s; pixmates.db on disk; no [characters] / [fx] / [storage] / [db] line; nothing of it left after the kill.
     settings.json is not required (MD-00 result 4, decided at MD-07): a clean profile writes it only when the
     first-run welcome is told, which needs the character awake and settled; a runner's session has had no input for
     longer than USER_IDLE_SLEEP_MS, so the character sleeps and the file may never appear inside 25 s.
  5. Silent per-user install (/S; /D= only with -InstallDir), shortcuts, HKCU uninstall key; then the quiet uninstall
     (only an uninstaller inside the install folder) removes folder, key and shortcuts. A sentinel file put into
     %APPDATA%\Pixmates before the uninstall must survive it; the folder's other entries must be the same as before
     the install (also catches an app start on the real profile).

  Every exe starts with an allow-listed environment (no CI secrets; PATH = System32); installer / uninstaller waits
  are bounded (300 s). Touches only what it starts: a tree is built only while the tracked process still runs (handle
  held, StartTime matches) and killed PID by PID, each PID re-checked against its CreationDate; leftovers of an app
  that already exited are found only by its unique temp-profile path on the command line. Refuses to run when Pixmates is
  already installed for this user. Compatible with Windows PowerShell 5.1 and pwsh 7; ASCII only (the Cyrillic path
  parts are built from code points).

.EXAMPLE
  pwsh -File .github/scripts/check-packaged.ps1
#>
[CmdletBinding()]
param(
  [string]$ReleaseDir = 'release',
  # Optional install folder (/D=); the default per-user root %LOCALAPPDATA%\Programs\Pixmates is what criterion 1 checks.
  [string]$InstallDir = '',
  [double]$MaxInstallerMB = 131,
  [double]$MaxZipMB = 166,
  [int]$AliveSeconds = 25
)

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

function Fail([string]$message) { throw "check-packaged: $message" }
function Say([string]$message) { Write-Host "check-packaged: $message" }
function Cyr([int[]]$codes) { -join ($codes | ForEach-Object { [char]$_ }) }

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$release = if ([IO.Path]::IsPathRooted($ReleaseDir)) { $ReleaseDir } else { Join-Path $repo $ReleaseDir }
$version = (Get-Content -Raw -Encoding UTF8 (Join-Path $repo 'package.json') | ConvertFrom-Json).version
# Same SemVer gate as ci.yml "Artifact paths": the version is checked before it becomes a path.
if ("$version" -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?\z') { Fail "unexpected package.json version '$version'" }
$installerName = "Pixmates-Setup-$version.exe"
$zipName = "Pixmates-$version-win-x64.zip"
$installer = Join-Path $release $installerName
$zip = Join-Path $release $zipName
$unpacked = Join-Path $release 'win-unpacked'

$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$work = Join-Path $tempRoot ('pixmates-check-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
# "profil'" / "arkhiv" in Cyrillic: a profile path with a space + Cyrillic, a zip folder with Cyrillic (plan Risks).
$userDataWord = Cyr 0x043F, 0x0440, 0x043E, 0x0444, 0x0456, 0x043B, 0x044C
$zipFolder = Join-Path $work (Cyr 0x0430, 0x0440, 0x0445, 0x0456, 0x0432)

$uninstallRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$defaultInstall = Join-Path $env:LOCALAPPDATA 'Programs\Pixmates'
$expectedInstall = [IO.Path]::GetFullPath($(if ($InstallDir) { $InstallDir } else { $defaultInstall })).TrimEnd('\')
$desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Pixmates.lnk' # OneDrive-redirected Desktop too
$startLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'Pixmates.lnk'
$appData = Join-Path $env:APPDATA 'Pixmates'
$sentinel = Join-Path $appData ('pixmates-check-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.sentinel')

$installedByUs = $false
$appDataCreated = $false
$sentinelWritten = $false
# Every process this script starts: Process (handle held), Id, StartTime, Marker (temp profile path or ''), Tree.
$tracked = New-Object System.Collections.Generic.List[object]

# Only these variables reach a started exe (rules/security.md: no CI secrets in the app); PATH is System32 only.
$envAllow = 'SystemRoot', 'windir', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH'

function Get-UninstallKey {
  Get-ChildItem $uninstallRoot -ErrorAction SilentlyContinue |
    Where-Object { "$($_.GetValue('DisplayName'))" -like 'Pixmates*' }
}

# Starts $file with the allow-listed environment (+ $extraEnv); returns the tracked entry.
function Start-Tracked([string]$file, [string]$arguments, [hashtable]$extraEnv, [string]$marker, [bool]$capture) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $file
  $psi.Arguments = $arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $capture
  $psi.RedirectStandardError = $capture
  $psi.WorkingDirectory = $work
  $psi.EnvironmentVariables.Clear()
  foreach ($name in $envAllow) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { $psi.EnvironmentVariables[$name] = $value }
  }
  $psi.EnvironmentVariables['PATH'] = Join-Path $env:SystemRoot 'System32'
  foreach ($key in $extraEnv.Keys) { $psi.EnvironmentVariables[$key] = $extraEnv[$key] }
  $process = [System.Diagnostics.Process]::Start($psi)
  $startTime = $null
  try { $startTime = $process.StartTime } catch { $startTime = $null } # exited already: nothing to kill later
  $entry = [pscustomobject]@{ Process = $process; Id = $process.Id; StartTime = $startTime; Marker = $marker; Tree = @{} }
  $tracked.Add($entry)
  $entry
}

$exeTimeoutSeconds = 300

# Runs an installer / uninstaller to its exit (at most $exeTimeoutSeconds; a hung one fails the run and the finally
# block kills it); NSIS wants its switches as one string with /D= last and unquoted.
function Invoke-Exe([string]$file, [string]$arguments) {
  $entry = Start-Tracked $file $arguments @{} '' $false
  if (-not $entry.Process.WaitForExit($exeTimeoutSeconds * 1000)) {
    Fail "$([IO.Path]::GetFileName($file)) $arguments did not exit within $exeTimeoutSeconds s"
  }
  $entry.Process.ExitCode
}

function Get-AsarHash([string]$root) { (Get-FileHash -Algorithm SHA256 (Join-Path $root 'resources\app.asar')).Hash }

function Test-Layout([string]$root, [string]$label) {
  foreach ($rel in 'Pixmates.exe', 'resources\app.asar',
    'resources\characters\pixmates.maid\manifest.json', 'resources\characters\pixmates.maid\sprites\atlas.png',
    'resources\fx\manifest.json', 'resources\fx\sprites\fx.png',
    'resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node') {
    if (-not (Test-Path -LiteralPath (Join-Path $root $rel))) { Fail "$label`: missing $rel" }
  }
  # MA-30: only the reserved pixmates.* built-ins ship, as plain folders (-Force lists hidden/system entries too).
  $entries = @(Get-ChildItem -Force -LiteralPath (Join-Path $root 'resources\characters'))
  $notDirs = @($entries | Where-Object { -not $_.PSIsContainer })
  if ($notDirs.Count -gt 0) { Fail "$label`: unexpected files in characters: $($notDirs.Name -join ', ')" }
  $foreign = @($entries | Where-Object { $_.Name -notlike 'pixmates.*' })
  if ($foreign.Count -gt 0) { Fail "$label`: unexpected packs: $($foreign.Name -join ', ')" }
  Say "$label`: layout ok ($($entries.Count) packs)"
}

# Every live process in the tree under $rootId (inclusive), as id -> creation date.
function Get-ProcessTree([int]$rootId) {
  $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)
  $tree = @{}
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($rootId)
  while ($queue.Count -gt 0) {
    $id = $queue.Dequeue()
    $self = $all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1
    if ($null -eq $self -or $tree.ContainsKey($id)) { continue }
    $tree[$id] = $self.CreationDate
    foreach ($child in $all | Where-Object { $_.ParentProcessId -eq $id -and $_.CreationDate -ge $self.CreationDate }) {
      $queue.Enqueue([int]$child.ProcessId)
    }
  }
  $tree
}

# Live processes of the app: in its tree map (PID + the same CreationDate) or carrying its marker (a per-run temp path).
function Get-Survivors([hashtable]$tree, [string]$marker) {
  $live = @(Get-CimInstance Win32_Process | Select-Object ProcessId, CreationDate, CommandLine)
  @($live | Where-Object {
      ($tree.ContainsKey([int]$_.ProcessId) -and $tree[[int]$_.ProcessId] -eq $_.CreationDate) -or
      ($marker -and $_.CommandLine -and $_.CommandLine.Contains($marker))
    })
}

# True while $entry's own process runs (handle held, so a reused PID never matches; StartTime double-checks).
function Test-OwnLive($entry) {
  if ($entry.Process.HasExited -or $null -eq $entry.StartTime) { return $false }
  $p = Get-Process -Id $entry.Id -ErrorAction SilentlyContinue
  $p -and $p.StartTime -eq $entry.StartTime
}

# If $entry's own process still runs: snapshots its tree (PID + CreationDate) into $entry.Tree and kills it PID by PID,
# root first, each PID only while its CreationDate still matches. An exited process gets no tree (its PID may be
# reused); its leftovers are found by the marker only.
function Stop-Tree($entry) {
  if (-not (Test-OwnLive $entry)) { return }
  $entry.Tree = Get-ProcessTree $entry.Id
  foreach ($id in @($entry.Id) + @($entry.Tree.Keys | Where-Object { $_ -ne $entry.Id })) {
    $now = Get-CimInstance Win32_Process -Filter "ProcessId = $id" | Select-Object -First 1
    if ($now -and $now.CreationDate -eq $entry.Tree[$id]) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  }
}

function Start-App([string]$exe, [string]$arguments, [string]$marker, [hashtable]$extraEnv = @{}) {
  $app = Start-Tracked $exe $arguments $extraEnv $marker $true
  $app | Add-Member Out $app.Process.StandardOutput.ReadToEndAsync()
  $app | Add-Member Err $app.Process.StandardError.ReadToEndAsync()
  $app
}

# Kills the app's tree (Stop-Tree), then returns its captured output; fails if anything of it survives.
function Stop-App($app, [string]$label) {
  Stop-Tree $app
  $deadline = (Get-Date).AddSeconds(15)
  do {
    $survivors = @(Get-Survivors $app.Tree $app.Marker)
    if ($survivors.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  [void]$app.Process.WaitForExit(5000)
  $null = [System.Threading.Tasks.Task]::WaitAll(@($app.Out, $app.Err), 10000)
  $output = $app.Out.Result + $app.Err.Result
  if ($survivors.Count -gt 0) { Fail "$label`: processes left after the kill: $($survivors.ProcessId -join ', ')" }
  $output
}

function New-Profile([string]$label) {
  $dir = Join-Path $work "$label $userDataWord"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $dir
}

function Get-FreePort {
  $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = $listener.LocalEndpoint.Port
  $listener.Stop()
  $port
}

function Test-Listening([int]$port) {
  $null -ne (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
}

function Wait-Until([scriptblock]$condition, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while (-not (& $condition)) {
    if ((Get-Date) -gt $deadline) { return $false }
    Start-Sleep -Milliseconds 250
  }
  $true
}

# Flips one letter's case inside the body of app.asar's top-level package.json: the header (and its hashes) stay as
# built and the JSON stays valid, so only the embedded asar integrity check can stop the app.
function Set-AsarTamper([string]$asarPath) {
  $fs = [IO.File]::Open($asarPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  try {
    $reader = New-Object IO.BinaryReader -ArgumentList $fs
    # Chromium pickle: uint32 4, uint32 header pickle size, uint32 payload size, uint32 JSON length, JSON.
    $null = $reader.ReadUInt32()
    $headerSize = $reader.ReadUInt32()
    $null = $reader.ReadUInt32()
    $jsonLength = $reader.ReadUInt32()
    $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$jsonLength)) | ConvertFrom-Json
    $entry = $header.files.'package.json'
    $start = 8 + [long]$headerSize + [long]$entry.offset
    $fs.Position = $start
    $body = $reader.ReadBytes([int]$entry.size)
    $text = [Text.Encoding]::UTF8.GetString($body)
    $match = [regex]::Match($text, '"description"\s*:\s*"[^a-z"]*([a-z])')
    if (-not $match.Success) { Fail 'integrity probe: no lowercase letter in app.asar package.json "description"' }
    # ASCII up to the match, so the character index is the byte index.
    $index = [Text.Encoding]::UTF8.GetByteCount($text.Substring(0, $match.Groups[1].Index))
    $fs.Position = $start + $index
    $fs.WriteByte([byte]($body[$index] -bxor 0x20))
  } finally {
    $fs.Dispose()
  }
}

# electron-builder.yml `electronFuses` key -> index in the fuse wire, from @electron/fuses 1.8.0 FuseV1Options
# (dist/config.js; the version app-builder-lib 26.18.0 flips with). A key missing here fails the check.
$fuseIndex = @{
  runAsNode = 0; enableCookieEncryption = 1; enableNodeOptionsEnvironmentVariable = 2; enableNodeCliInspectArguments = 3
  enableEmbeddedAsarIntegrityValidation = 4; onlyLoadAppFromAsar = 5; loadBrowserProcessSpecificV8Snapshot = 6
  grantFileProtocolExtraPrivileges = 7
}
$fuseSentinel = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'

# The `electronFuses:` block of electron-builder.yml as name -> bool (two-space keys, true / false, comments skipped).
function Get-ConfiguredFuses {
  $fuses = [ordered]@{}
  $inBlock = $false
  foreach ($line in Get-Content -Encoding UTF8 -LiteralPath (Join-Path $repo 'electron-builder.yml')) {
    if ($line -cmatch '^electronFuses:\s*$') { $inBlock = $true; continue }
    if (-not $inBlock -or $line -match '^\s*(#|$)') { continue }
    if ($line -notmatch '^\s') { break }
    if ($line -cnotmatch '^  ([A-Za-z0-9]+):\s*(true|false)\s*(#.*)?$') { Fail "electron-builder.yml electronFuses: unreadable line '$line'" }
    if (-not $fuseIndex.Contains($Matches[1])) { Fail "electron-builder.yml electronFuses: no wire index known for '$($Matches[1])'" }
    $fuses[$Matches[1]] = $Matches[2] -eq 'true'
  }
  if ($fuses.Count -eq 0) { Fail 'electron-builder.yml: no electronFuses block' }
  $fuses
}

# Byte offsets of every $fuseSentinel in $path, read in 16 MiB chunks (ISO-8859-1 maps bytes 1:1 to chars).
function Find-Sentinel([string]$path) {
  $latin1 = [Text.Encoding]::GetEncoding(28591)
  $hits = New-Object System.Collections.Generic.List[long]
  $keepMax = $fuseSentinel.Length - 1
  $buffer = New-Object byte[] (16MB + $keepMax)
  $fs = [IO.File]::OpenRead($path)
  try {
    $kept = 0
    $base = [long]0 # file offset of $buffer[0]
    while (($read = $fs.Read($buffer, $kept, 16MB)) -gt 0) {
      $count = $kept + $read
      $text = $latin1.GetString($buffer, 0, $count)
      $at = $text.IndexOf($fuseSentinel, [StringComparison]::Ordinal)
      while ($at -ge 0) {
        $hits.Add($base + $at)
        $at = $text.IndexOf($fuseSentinel, $at + 1, [StringComparison]::Ordinal)
      }
      # Keep the last length-1 bytes: a sentinel across the boundary is found next round, never twice.
      $kept = [Math]::Min($keepMax, $count)
      [Array]::Copy($buffer, $count - $kept, $buffer, 0, $kept)
      $base += $count - $kept
    }
  } finally {
    $fs.Dispose()
  }
  , $hits.ToArray()
}

# Static fuse check: the exe's fuse wire holds every value electron-builder.yml configures. Covers the fuses with no
# behavioural probe (onlyLoadAppFromAsar, cookie encryption, grantFileProtocolExtraPrivileges) too.
function Test-FuseWire([string]$root, [string]$label) {
  $exe = Join-Path $root 'Pixmates.exe'
  $hits = Find-Sentinel $exe
  if ($hits.Count -ne 1) { Fail "$label`: expected one fuse sentinel in Pixmates.exe, found $($hits.Count)" }
  $fs = [IO.File]::OpenRead($exe)
  try {
    $fs.Position = $hits[0] + $fuseSentinel.Length
    $head = New-Object byte[] 2
    if ($fs.Read($head, 0, 2) -ne 2) { Fail "$label`: fuse wire truncated" }
    $wire = New-Object byte[] $head[1]
    if ($fs.Read($wire, 0, $wire.Length) -ne $wire.Length) { Fail "$label`: fuse wire truncated" }
  } finally {
    $fs.Dispose()
  }
  if ($head[0] -ne 1) { Fail "$label`: fuse wire version $($head[0]), expected 1" }
  $states = @()
  foreach ($name in $configuredFuses.Keys) {
    $index = $fuseIndex[$name]
    if ($index -ge $wire.Length) { Fail "$label`: fuse wire has $($wire.Length) fuses, no index $index ($name)" }
    $want = if ($configuredFuses[$name]) { 0x31 } else { 0x30 } # '1' enabled, '0' disabled ('r' = removed)
    if ($wire[$index] -ne $want) {
      Fail ("$label`: fuse $name (index $index) is 0x{0:X2}, electron-builder.yml wants {1}" -f $wire[$index], $configuredFuses[$name])
    }
    $states += "$name=$([char]$wire[$index])"
  }
  Say "$label`: fuse wire v1 ($($wire.Length) fuses) = electron-builder.yml ($($states -join ', '))"
}

function Test-Fuses([string]$exe, [string]$label) {
  # RunAsNode fuse off: the exe ignores ELECTRON_RUN_AS_NODE and starts the app (here on a temp profile) instead of
  # evaluating -e. The profile switch goes after `--`: Electron's Node rejects an unknown option even after -e, while
  # main reads --user-data-dir from argv either way (app/argv.ts). Checked against a fuse-on copy: marker printed.
  $userData = New-Profile "$label node-probe"
  $app = Start-App $exe "-e `"process.stdout.write('PIXMATES_RAN_AS_NODE')`" -- `"--user-data-dir=$userData`"" $userData @{ ELECTRON_RUN_AS_NODE = '1' }
  $exitedEarly = $app.Process.WaitForExit(8000)
  $output = Stop-App $app "$label node-probe"
  if ($output.Contains('PIXMATES_RAN_AS_NODE')) { Fail "$label`: ELECTRON_RUN_AS_NODE=1 runs the exe as Node (fuse runAsNode on)" }
  if ($exitedEarly) { Fail "$label`: exe exited within 8 s under ELECTRON_RUN_AS_NODE=1 (expected the app to run)" }
  Say "$label`: ELECTRON_RUN_AS_NODE ignored"

  # EnableNodeCliInspectArguments off: Node never opens the inspector. The app's launch guard (main/app/
  # launch-guard.ts) then exits 1 on any --inspect*, so the exit code is not the proof: the inspector's own stderr line
  # and the port are. With the fuse on, Node prints "Debugger listening on ws://..." before main runs (the banner is
  # the proof: the guard exits within ~0.3 s, so the Listen poll is only a second net that rarely sees the port).
  $userData = New-Profile "$label inspect-probe"
  $port = Get-FreePort
  $app = Start-App $exe "--inspect=127.0.0.1:$port `"--user-data-dir=$userData`"" $userData
  $listened = $false
  $deadline = (Get-Date).AddSeconds(20)
  while (-not $app.Process.HasExited -and (Get-Date) -lt $deadline) {
    if (Test-Listening $port) { $listened = $true }
    Start-Sleep -Milliseconds 100
  }
  $exited = $app.Process.HasExited
  $output = Stop-App $app "$label inspect-probe"
  if ($output.Contains('Debugger listening on')) { Fail "$label`: --inspect opened the Node inspector (fuse enableNodeCliInspectArguments on)" }
  if ($listened) { Fail "$label`: --inspect port $port was in Listen" }
  if (-not $exited) { Fail "$label`: --inspect did not exit within 20 s (launch guard)" }
  Say "$label`: --inspect=127.0.0.1:$port opened no inspector (no banner, port never in Listen); launch guard exit $($app.Process.ExitCode)"

  # EnableNodeOptionsEnvironmentVariable off: Electron drops NODE_OPTIONS unread and, with ELECTRON_ENABLE_LOGGING
  # (set here; the env allow-list would strip it), logs "NODE_OPTIONS ignored due to disabled nodeOptions fuse"
  # (node_bindings.cc). That line is required, so the probe cannot pass on silence. With the fuse on, a packaged app
  # still refuses --require but logs "Most NODE_OPTIONs are not supported in packaged apps" instead, which fails it,
  # as does the marker (an unpackaged electron.exe runs the probe and writes it).
  # Forward slashes: NODE_OPTIONS treats a backslash inside quotes as an escape. The app must reach main
  # (pixmates.db) so the probe had its chance to run.
  $userData = New-Profile "$label node-options-probe"
  $probe = (Join-Path $work 'probe.js').Replace('\', '/')
  $probeMarker = Join-Path $work 'node-options-ran.txt'
  Set-Content -LiteralPath $probe -Encoding ASCII -Value "require('fs').writeFileSync('$($probeMarker.Replace('\', '/'))', 'ran');"
  $app = Start-App $exe "`"--user-data-dir=$userData`"" $userData @{ NODE_OPTIONS = "--require `"$probe`""; ELECTRON_ENABLE_LOGGING = '1' }
  $db = Wait-Until { Test-Path -LiteralPath (Join-Path $userData 'pixmates.db') } 20
  $output = Stop-App $app "$label node-options-probe"
  if (Test-Path -LiteralPath $probeMarker) { Fail "$label`: NODE_OPTIONS --require ran (fuse enableNodeOptionsEnvironmentVariable on)" }
  if ($output.Contains('Most NODE_OPTIONs are not supported')) { Fail "$label`: Electron read NODE_OPTIONS (fuse enableNodeOptionsEnvironmentVariable on)" }
  if (-not $output.Contains('NODE_OPTIONS ignored due to disabled nodeOptions fuse')) {
    Fail "$label`: no 'NODE_OPTIONS ignored due to disabled nodeOptions fuse' log under ELECTRON_ENABLE_LOGGING=1"
  }
  if (-not $db) { Fail "$label`: no pixmates.db within 20 s under NODE_OPTIONS (expected the app to run)" }
  Say "$label`: NODE_OPTIONS --require ignored (app ran, probe did not, Electron logged the disabled fuse)"
}

# EnableEmbeddedAsarIntegrityValidation on: a copy with a tampered app.asar must not start.
function Test-AsarIntegrity([string]$source, [string]$label) {
  $copy = Join-Path $work "$label tampered"
  Copy-Item -Recurse -LiteralPath $source -Destination $copy
  Set-AsarTamper (Join-Path $copy 'resources\app.asar')
  $userData = New-Profile "$label integrity-probe"
  $app = Start-App (Join-Path $copy 'Pixmates.exe') "`"--user-data-dir=$userData`"" $userData
  $exited = $app.Process.WaitForExit(20000)
  $db = Test-Path -LiteralPath (Join-Path $userData 'pixmates.db')
  $null = Stop-App $app "$label integrity-probe"
  if (-not $exited) { Fail "$label`: tampered app.asar still running after 20 s (asar integrity validation off)" }
  if ($app.Process.ExitCode -eq 0) { Fail "$label`: tampered app.asar exited 0" }
  if ($db) { Fail "$label`: tampered app.asar reached main (pixmates.db written)" }
  Remove-Item -Recurse -Force -LiteralPath $copy
  Say ("$label`: tampered app.asar refused (exit 0x{0:X8}, no pixmates.db)" -f $app.Process.ExitCode)
}

function Test-Smoke([string]$exe, [string]$label) {
  $userData = New-Profile "$label smoke"
  $app = Start-App $exe "`"--user-data-dir=$userData`"" $userData
  $exited = $app.Process.WaitForExit($AliveSeconds * 1000)
  $db = Test-Path -LiteralPath (Join-Path $userData 'pixmates.db')
  $output = Stop-App $app "$label smoke"
  if ($exited) { Fail "$label`: exited before $AliveSeconds s (code $($app.Process.ExitCode)):`n$output" }
  if (-not $db) { Fail "$label`: no pixmates.db in the profile at $AliveSeconds s:`n$output" }
  $bad = @($output -split "`r?`n" | Where-Object { $_ -match '\[(characters|fx|storage|db)\]' })
  if ($bad.Count -gt 0) { Fail "$label`: error lines:`n$($bad -join "`n")" }
  Say "$label`: alive at $AliveSeconds s, pixmates.db written, no [characters]/[fx]/[storage]/[db] lines, tree gone"
}

# %APPDATA%\Pixmates entries other than our sentinel; -1 = no folder.
function Get-AppDataEntries {
  if (-not (Test-Path -LiteralPath $appData)) { return -1 }
  @(Get-ChildItem -Force -LiteralPath $appData | Where-Object { $_.FullName -ne $sentinel }).Count
}

function Invoke-Uninstall {
  $key = @(Get-UninstallKey)
  if ($key.Count -ne 1) { Fail "expected one Pixmates uninstall key, found $($key.Count)" }
  $quiet = (Get-ItemProperty $key[0].PSPath).QuietUninstallString
  if ($quiet -notmatch '^"([^"]+)"\s*(.*)$') { Fail "unexpected QuietUninstallString: $quiet" }
  $exe = [IO.Path]::GetFullPath($Matches[1])
  $arguments = $Matches[2]
  # Run only the uninstaller of the install this script made (a stray key could point anywhere).
  if (-not $exe.StartsWith($expectedInstall + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Fail "QuietUninstallString exe is outside $expectedInstall`: $exe"
  }
  $code = Invoke-Exe $exe $arguments
  if ($code -ne 0) { Fail "uninstaller exit code $code" }
  # The uninstaller re-launches a temp copy of itself and returns early: poll until the folder and the key are gone
  # (the key goes after the folder).
  if (-not (Wait-Until { -not (Test-Path -LiteralPath $expectedInstall) -and @(Get-UninstallKey).Count -eq 0 } 120)) {
    Fail "install folder or uninstall key still there: $expectedInstall"
  }
  $script:installedByUs = $false
}

$failed = $false
try {
  # 1. Artifacts and sizes.
  foreach ($file in $installer, "$installer.blockmap", $zip) {
    if (-not (Test-Path -LiteralPath $file)) { Fail "missing artifact $file" }
  }
  $installerMB = (Get-Item -LiteralPath $installer).Length / 1e6
  $zipMB = (Get-Item -LiteralPath $zip).Length / 1e6
  Say ('{0} {1:N1} MB (gate {2}), {3} {4:N1} MB (gate {5})' -f $installerName, $installerMB, $MaxInstallerMB, $zipName, $zipMB, $MaxZipMB)
  if ($installerMB -gt $MaxInstallerMB) { Fail "installer over the size gate" }
  if ($zipMB -gt $MaxZipMB) { Fail "zip over the size gate" }

  New-Item -ItemType Directory -Force -Path $work | Out-Null
  $configuredFuses = Get-ConfiguredFuses

  # 2. Layout: win-unpacked, then the zip (files at the archive root) extracted into a Cyrillic folder.
  Test-Layout $unpacked 'win-unpacked'
  Test-FuseWire $unpacked 'win-unpacked'
  $asar = Get-AsarHash $unpacked
  Expand-Archive -LiteralPath $zip -DestinationPath $zipFolder
  Test-Layout $zipFolder 'zip'
  Test-FuseWire $zipFolder 'zip'
  if ((Get-AsarHash $zipFolder) -ne $asar) { Fail 'zip: app.asar differs from win-unpacked' }
  Say "zip: app.asar SHA-256 = win-unpacked ($($asar.Substring(0, 12).ToLower())...)"

  # 3 + 4. Fuses and smoke on the zip copy (the same bits as win-unpacked).
  $zipExe = Join-Path $zipFolder 'Pixmates.exe'
  Test-Fuses $zipExe 'zip'
  Test-AsarIntegrity $zipFolder 'zip'
  Test-Smoke $zipExe 'zip'

  # 5. Silent per-user install. Never touch an existing install of this user.
  if (@(Get-UninstallKey).Count -gt 0 -or (Test-Path -LiteralPath $expectedInstall)) {
    Fail "Pixmates is already installed for this user ($expectedInstall); uninstall it first"
  }
  $appDataBefore = Get-AppDataEntries
  $installArgs = if ($InstallDir) { "/S /D=$expectedInstall" } else { '/S' } # /D= last and unquoted (NSIS)
  $script:installedByUs = $true
  $code = Invoke-Exe $installer $installArgs
  if ($code -ne 0) { Fail "installer exit code $code" }
  if (-not (Test-Path -LiteralPath (Join-Path $expectedInstall 'Pixmates.exe'))) { Fail "not installed into $expectedInstall" }
  $key = @(Get-UninstallKey)
  if ($key.Count -ne 1) { Fail "expected one HKCU uninstall key, found $($key.Count)" }
  foreach ($link in $desktopLink, $startLink) {
    if (-not (Test-Path -LiteralPath $link)) { Fail "missing shortcut $link" }
  }
  Test-Layout $expectedInstall 'installed'
  Test-FuseWire $expectedInstall 'installed'
  if ((Get-AsarHash $expectedInstall) -ne $asar) { Fail 'installed: app.asar differs from win-unpacked' }
  Say "installed: $expectedInstall, HKCU key, desktop + Start menu shortcuts, same app.asar"
  Test-Smoke (Join-Path $expectedInstall 'Pixmates.exe') 'installed'

  # The real profile must be as before the install (an app start on it would add entries), then gets a sentinel
  # that the uninstall must keep (deleteAppDataOnUninstall: false).
  $appDataMid = Get-AppDataEntries
  if ($appDataMid -ne $appDataBefore) { Fail "%APPDATA%\Pixmates changed during install + smoke ($appDataBefore -> $appDataMid entries)" }
  if (-not (Test-Path -LiteralPath $appData)) {
    New-Item -ItemType Directory -Path $appData | Out-Null
    $script:appDataCreated = $true
  }
  Set-Content -LiteralPath $sentinel -Encoding ASCII -Value 'check-packaged.ps1 sentinel; safe to delete'
  $script:sentinelWritten = $true

  Invoke-Uninstall
  foreach ($link in $desktopLink, $startLink) {
    if (Test-Path -LiteralPath $link) { Fail "shortcut still there: $link" }
  }
  if (-not (Test-Path -LiteralPath $sentinel)) { Fail "uninstall removed the sentinel in %APPDATA%\Pixmates (user data deleted)" }
  $appDataAfter = Get-AppDataEntries
  $expectedAfter = if ($appDataCreated) { 0 } else { $appDataBefore }
  if ($appDataAfter -ne $expectedAfter) { Fail "%APPDATA%\Pixmates changed on uninstall ($expectedAfter -> $appDataAfter entries)" }
  Say "uninstalled: folder, key and shortcuts gone; %APPDATA%\Pixmates kept (sentinel survived, $appDataAfter other entries as before)"
  Say 'all checks passed'
} catch {
  $failed = $true
  Write-Host $_.Exception.Message
} finally {
  # Still-running tracked processes: their tree, PID by PID. Then every leftover of a tree snapshot (PID +
  # CreationDate) or with the entry's temp-profile marker, including entries Stop-App never reached.
  foreach ($entry in $tracked) {
    try {
      Stop-Tree $entry
      foreach ($left in @(Get-Survivors $entry.Tree $entry.Marker)) {
        Stop-Process -Id $left.ProcessId -Force -ErrorAction SilentlyContinue
      }
    } catch { Write-Host "cleanup: $($_.Exception.Message)" }
  }
  if ($installedByUs -and (@(Get-UninstallKey).Count -eq 1)) {
    try { Invoke-Uninstall } catch { Write-Host "cleanup: $($_.Exception.Message)" }
  }
  if ($sentinelWritten) { Remove-Item -Force -LiteralPath $sentinel -ErrorAction SilentlyContinue }
  if ($appDataCreated -and (Test-Path -LiteralPath $appData) -and @(Get-ChildItem -Force -LiteralPath $appData).Count -eq 0) {
    Remove-Item -Force -LiteralPath $appData -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue }
}
if ($failed) { exit 1 }
