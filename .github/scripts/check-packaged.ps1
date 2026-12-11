<#
.SYNOPSIS
  Checks the packaged Pixmates build after `pnpm dist` (M-DIST MD-02; plan docs/plans/2026-12-10-m-dist.md criteria
  1-3, ADR 020). Shared by CI `build` and the release workflow.

.DESCRIPTION
  1. Artifacts: Pixmates-Setup-<v>.exe (+ its .blockmap) and Pixmates-<v>-win-x64.zip exist; size gates (plan
     section MD-00 fix 2: measured + 10 %).
  2. Layout (was the ci.yml block): exe, app.asar, the default pack, FX atlas; only pixmates.* packs, as folders. Run
     on win-unpacked, the extracted zip and the installed folder; app.asar has the same SHA-256 in all three.
  3. Fuses: with ELECTRON_RUN_AS_NODE=1 the exe does not run as Node; `--inspect` exits 1.
  4. Smoke (criterion 3) on the extracted zip and the installed app: --user-data-dir with spaces + Cyrillic, PATH =
     System32 only; alive at 25 s; pixmates.db on disk; no [characters] / [fx] / [storage] / [db] line; nothing
     left after `taskkill /T`.
  5. Silent per-user install (/S; /D= only with -InstallDir), shortcuts, HKCU uninstall key; then the quiet uninstall
     removes folder, key and shortcuts and keeps %APPDATA%\Pixmates.

  Touches only what it starts: processes are tracked by PID tree and by the temp profile path. Refuses to run when
  Pixmates is already installed for this user. Compatible with Windows PowerShell 5.1 and pwsh 7; ASCII only (the
  Cyrillic path parts are built from code points).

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
$expectedInstall = if ($InstallDir) { $InstallDir } else { $defaultInstall }
$desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Pixmates.lnk' # OneDrive-redirected Desktop too
$startLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'Pixmates.lnk'
$appData = Join-Path $env:APPDATA 'Pixmates'

$installedByUs = $false
$started = New-Object System.Collections.Generic.List[int]

function Get-UninstallKey {
  Get-ChildItem $uninstallRoot -ErrorAction SilentlyContinue |
    Where-Object { "$($_.GetValue('DisplayName'))" -like 'Pixmates*' }
}

# Start-Process + exit code: touching Handle before the exit keeps ExitCode readable in Windows PowerShell 5.1.
function Invoke-Exe([string]$file, [string[]]$arguments) {
  $p = Start-Process -FilePath $file -ArgumentList $arguments -PassThru
  $null = $p.Handle
  $p.WaitForExit()
  $p.ExitCode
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

function Get-Survivors([hashtable]$tree, [string]$marker) {
  $live = @(Get-CimInstance Win32_Process | Select-Object ProcessId, CreationDate, CommandLine)
  @($live | Where-Object {
      ($tree.ContainsKey([int]$_.ProcessId) -and $tree[[int]$_.ProcessId] -eq $_.CreationDate) -or
      ($marker -and $_.CommandLine -and $_.CommandLine.Contains($marker))
    })
}

# Starts $exe with PATH = System32 only and no ELECTRON_RUN_AS_NODE (unless $extraEnv adds it); stdout + stderr captured.
function Start-App([string]$exe, [string]$arguments, [hashtable]$extraEnv = @{}) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = $arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.WorkingDirectory = $work
  $psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE')
  $psi.EnvironmentVariables['PATH'] = Join-Path $env:SystemRoot 'System32'
  foreach ($key in $extraEnv.Keys) { $psi.EnvironmentVariables[$key] = $extraEnv[$key] }
  $process = [System.Diagnostics.Process]::Start($psi)
  $started.Add($process.Id)
  [pscustomobject]@{
    Process = $process
    Out = $process.StandardOutput.ReadToEndAsync()
    Err = $process.StandardError.ReadToEndAsync()
  }
}

# Kills the app's tree (own PIDs only), then returns its captured output; fails if anything of it survives.
function Stop-App($app, [string]$marker, [string]$label) {
  $tree = Get-ProcessTree $app.Process.Id
  if (-not $app.Process.HasExited) {
    & "$env:SystemRoot\System32\taskkill.exe" /PID $app.Process.Id /T /F | Out-Null
  }
  $deadline = (Get-Date).AddSeconds(15)
  do {
    $survivors = @(Get-Survivors $tree $marker)
    if ($survivors.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  [void]$app.Process.WaitForExit(5000)
  $null = [System.Threading.Tasks.Task]::WaitAll(@($app.Out, $app.Err), 10000)
  $output = $app.Out.Result + $app.Err.Result
  if ($survivors.Count -gt 0) { Fail "$label`: processes left after taskkill /T: $($survivors.ProcessId -join ', ')" }
  $output
}

function New-Profile([string]$label) {
  $dir = Join-Path $work "$label $userDataWord"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $dir
}

function Test-Fuses([string]$exe, [string]$label) {
  # RunAsNode fuse off: the exe ignores ELECTRON_RUN_AS_NODE and starts the app (here on a temp profile) instead of
  # evaluating -e. The profile switch goes after `--`: Electron's Node rejects an unknown option even after -e, while
  # main reads --user-data-dir from argv either way (app/argv.ts). Checked against a fuse-on electron.exe: marker.
  $userData = New-Profile "$label node-probe"
  $app = Start-App $exe "-e `"process.stdout.write('PIXMATES_RAN_AS_NODE')`" -- `"--user-data-dir=$userData`"" @{ ELECTRON_RUN_AS_NODE = '1' }
  $exitedEarly = $app.Process.WaitForExit(8000)
  $output = Stop-App $app $userData "$label node-probe"
  if ($output.Contains('PIXMATES_RAN_AS_NODE')) { Fail "$label`: ELECTRON_RUN_AS_NODE=1 runs the exe as Node (fuse runAsNode on)" }
  if ($exitedEarly) { Fail "$label`: exe exited within 8 s under ELECTRON_RUN_AS_NODE=1 (expected the app to run)" }
  Say "$label`: ELECTRON_RUN_AS_NODE ignored"

  # --inspect: the fuse drops the Node inspector switch and the app's debugger guard exits 1 (rules/security.md).
  $userData = New-Profile "$label inspect-probe"
  $app = Start-App $exe "--inspect `"--user-data-dir=$userData`""
  $exited = $app.Process.WaitForExit(20000)
  $null = Stop-App $app $userData "$label inspect-probe"
  if (-not $exited) { Fail "$label`: --inspect did not exit within 20 s" }
  if ($app.Process.ExitCode -ne 1) { Fail "$label`: --inspect exit code $($app.Process.ExitCode), expected 1" }
  Say "$label`: --inspect exits 1"
}

function Test-Smoke([string]$exe, [string]$label) {
  $userData = New-Profile "$label smoke"
  $app = Start-App $exe "`"--user-data-dir=$userData`""
  $exited = $app.Process.WaitForExit($AliveSeconds * 1000)
  $db = Test-Path -LiteralPath (Join-Path $userData 'pixmates.db')
  $output = Stop-App $app $userData "$label smoke"
  if ($exited) { Fail "$label`: exited before $AliveSeconds s (code $($app.Process.ExitCode)):`n$output" }
  if (-not $db) { Fail "$label`: no pixmates.db in the profile at $AliveSeconds s:`n$output" }
  $bad = @($output -split "`r?`n" | Where-Object { $_ -match '\[(characters|fx|storage|db)\]' })
  if ($bad.Count -gt 0) { Fail "$label`: error lines:`n$($bad -join "`n")" }
  Say "$label`: alive at $AliveSeconds s, pixmates.db written, no [characters]/[fx]/[storage]/[db] lines, tree gone"
}

function Wait-Until([scriptblock]$condition, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while (-not (& $condition)) {
    if ((Get-Date) -gt $deadline) { return $false }
    Start-Sleep -Milliseconds 500
  }
  $true
}

function Invoke-Uninstall {
  $key = @(Get-UninstallKey)
  if ($key.Count -ne 1) { Fail "expected one Pixmates uninstall key, found $($key.Count)" }
  $quiet = (Get-ItemProperty $key[0].PSPath).QuietUninstallString
  if ($quiet -notmatch '^"([^"]+)"\s*(.*)$') { Fail "unexpected QuietUninstallString: $quiet" }
  $code = Invoke-Exe $Matches[1] ($Matches[2] -split '\s+')
  if ($code -ne 0) { Fail "uninstaller exit code $code" }
  # The uninstaller re-launches a temp copy of itself and returns early: poll until the folder is gone.
  if (-not (Wait-Until { -not (Test-Path -LiteralPath $expectedInstall) } 120)) { Fail "install folder still there: $expectedInstall" }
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

  # 2. Layout: win-unpacked, then the zip (files at the archive root) extracted into a Cyrillic folder.
  Test-Layout $unpacked 'win-unpacked'
  $asar = Get-AsarHash $unpacked
  Expand-Archive -LiteralPath $zip -DestinationPath $zipFolder
  Test-Layout $zipFolder 'zip'
  if ((Get-AsarHash $zipFolder) -ne $asar) { Fail 'zip: app.asar differs from win-unpacked' }
  Say "zip: app.asar SHA-256 = win-unpacked ($($asar.Substring(0, 12).ToLower())...)"

  # 3 + 4. Fuses and smoke on the zip copy (the same bits as win-unpacked).
  $zipExe = Join-Path $zipFolder 'Pixmates.exe'
  Test-Fuses $zipExe 'zip'
  Test-Smoke $zipExe 'zip'

  # 5. Silent per-user install. Never touch an existing install of this user.
  if (@(Get-UninstallKey).Count -gt 0 -or (Test-Path -LiteralPath $expectedInstall)) {
    Fail "Pixmates is already installed for this user ($expectedInstall); uninstall it first"
  }
  $appDataBefore = if (Test-Path -LiteralPath $appData) { @(Get-ChildItem -Force -LiteralPath $appData).Count } else { -1 }
  $installArgs = @('/S')
  if ($InstallDir) { $installArgs += "/D=$InstallDir" } # /D= must be last and unquoted (NSIS)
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
  if ((Get-AsarHash $expectedInstall) -ne $asar) { Fail 'installed: app.asar differs from win-unpacked' }
  Say "installed: $expectedInstall, HKCU key, desktop + Start menu shortcuts, same app.asar"
  Test-Smoke (Join-Path $expectedInstall 'Pixmates.exe') 'installed'

  Invoke-Uninstall
  if (@(Get-UninstallKey).Count -gt 0) { Fail 'uninstall key still there' }
  foreach ($link in $desktopLink, $startLink) {
    if (Test-Path -LiteralPath $link) { Fail "shortcut still there: $link" }
  }
  $appDataAfter = if (Test-Path -LiteralPath $appData) { @(Get-ChildItem -Force -LiteralPath $appData).Count } else { -1 }
  if ($appDataAfter -ne $appDataBefore) { Fail "%APPDATA%\Pixmates changed on uninstall ($appDataBefore -> $appDataAfter entries)" }
  Say "uninstalled: folder, key and shortcuts gone; %APPDATA%\Pixmates untouched"
  Say 'all checks passed'
} catch {
  $failed = $true
  Write-Host $_.Exception.Message
} finally {
  foreach ($id in $started) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and $p.Path -and $p.Path -like '*Pixmates.exe') { & "$env:SystemRoot\System32\taskkill.exe" /PID $id /T /F 2>$null | Out-Null }
  }
  if ($installedByUs -and (@(Get-UninstallKey).Count -eq 1)) {
    try { Invoke-Uninstall } catch { Write-Host "cleanup: $($_.Exception.Message)" }
  }
  if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue }
}
if ($failed) { exit 1 }
