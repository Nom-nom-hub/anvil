# Windows launch check for the Anvil desktop shell.
#
# Starts the built portable Anvil.exe, reads the port the shell logs to
# %USERPROFILE%\Anvil\logs\backend.log, waits for http://127.0.0.1:<port>/api/health
# to answer {"ok":true}, checks that the shell logged the window navigation,
# then closes the app and checks that the backend node.exe is stopped too.
#
# If the runner has no WebView2 runtime, no Tauri window can open there. In that
# case the check prints a warning and skips, so the release is not blocked by
# the runner image.
param(
  [Parameter(Mandatory = $true)][string]$PortableDir
)

$ErrorActionPreference = "Stop"

$portable = (Resolve-Path $PortableDir).Path
$exe = Join-Path $portable "Anvil.exe"
if (-not (Test-Path -PathType Leaf $exe)) { throw "Anvil.exe not found at $exe" }

# 1. Can this runner open a WebView2 window at all?
$webview2Keys = @(
  "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
)
$webview2 = @()
foreach ($key in $webview2Keys) {
  if (Test-Path $key) {
    $version = (Get-ItemProperty $key).pv
    if ($version -and $version -ne "0.0.0.0") { $webview2 += $version }
  }
}
if ($webview2.Count -eq 0) {
  Write-Host "::warning title=Windows launch check skipped::This runner has no WebView2 runtime, so it cannot open a WebView2 window. The window launch check was skipped."
  exit 0
}
Write-Host "WebView2 runtime on this runner: $($webview2 -join ', ')"

$log = Join-Path $env:USERPROFILE "Anvil\logs\backend.log"
Remove-Item $log -ErrorAction SilentlyContinue

$proc = $null
function Stop-Leftovers {
  if ($proc -and -not $proc.HasExited) {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
  $leftovers = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$portable*" }
  foreach ($item in $leftovers) {
    try { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue } catch { }
  }
}

try {
  $proc = Start-Process -FilePath $exe -WorkingDirectory $portable -PassThru
  Write-Host "Started Anvil.exe, pid $($proc.Id)"

  # 2. Wait for the shell to log the port it picked.
  $port = $null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path $log) {
      $text = Get-Content $log -Raw -ErrorAction SilentlyContinue
      if ($text -and $text -match "chosen port\s+(\d+)") { $port = [int]$Matches[1]; break }
    }
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $port) {
    if (Test-Path $log) { Write-Host "--- backend.log ---"; Get-Content $log -Tail 60 }
    throw "The shell did not log a backend port within 60 seconds (Anvil.exe exited: $($proc.HasExited))."
  }
  Write-Host "The shell chose port $port"

  # 3. Wait for the health route. The shell has the same 180 s limit.
  $healthy = $false
  $healthDeadline = (Get-Date).AddSeconds(180)
  $lastBody = ""
  while ((Get-Date) -lt $healthDeadline) {
    if ($proc.HasExited) { break }
    try {
      $response = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 3
      $lastBody = $response.Content.Trim()
      if ($response.StatusCode -eq 200 -and $lastBody -eq '{"ok":true}') { $healthy = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  if (-not $healthy) {
    if (Test-Path $log) { Write-Host "--- backend.log ---"; Get-Content $log -Tail 80 }
    throw "The backend on port $port did not answer /api/health with {""ok"":true} within 180 seconds. Last answer: '$lastBody'."
  }
  Write-Host "Health check on port $port answered {""ok"":true}"

  # 4. The shell must log that the window went to the local app, and the window must exist.
  $navigated = $false
  $navigateDeadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $navigateDeadline) {
    $text = Get-Content $log -Raw -ErrorAction SilentlyContinue
    if ($text -and $text -match "window navigated to http://127\.0\.0\.1:$port/") { $navigated = $true; break }
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 300
  }
  if (-not $navigated) {
    if (Test-Path $log) { Write-Host "--- backend.log ---"; Get-Content $log -Tail 40 }
    throw "The shell did not log the window navigation to http://127.0.0.1:$port/ (Anvil.exe exited: $($proc.HasExited))."
  }
  $title = ""
  $titleDeadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $titleDeadline) {
    if ($proc.HasExited) { break }
    $proc.Refresh()
    $title = $proc.MainWindowTitle
    if ($title) { break }
    Start-Sleep -Milliseconds 300
  }
  if (-not $title) {
    throw "Anvil.exe is running but Windows does not report a window for it, so no WebView2 window opened."
  }
  Write-Host "Window is open, title: '$title'"

  # 5. Close the window like a user would, and check that the backend stops too.
  Write-Host "Closing Anvil.exe"
  [void]$proc.CloseMainWindow()
  if (-not $proc.WaitForExit(15000)) {
    Stop-Leftovers
    throw "Anvil.exe did not close within 15 seconds after the window was closed."
  }
  Start-Sleep -Seconds 2
  $stillRunning = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$portable*" }
  if ($stillRunning) {
    Stop-Leftovers
    throw "The backend node.exe was still running 2 seconds after the window closed."
  }
  Write-Host "Backend stopped when the window closed."
  Write-Host "LAUNCH CHECK PASSED: Anvil.exe opened a window, the backend on port $port answered {""ok"":true}, the window went to the local app, and the app closed cleanly."
} catch {
  $message = $_.Exception.Message
  Stop-Leftovers
  $logTail = "(no log file at $log)"
  try {
    if (Test-Path $log) {
      $lines = Get-Content $log -ErrorAction SilentlyContinue
      $logTail = ($lines -join " / ") -replace "\r?\n", " / "
      if ($logTail.Length -gt 3000) {
        $logTail = $logTail.Substring(0, 1200) + " ... " + $logTail.Substring($logTail.Length - 1600)
      }
    }
  } catch { }
  Write-Host "LAUNCH CHECK FAILED: $message"
  if (Test-Path $log) { Write-Host "--- backend.log ---"; Get-Content $log }
  $annotation = "$message Last log lines: $logTail" -replace "\r?\n", " / "
  Write-Host "::error title=Windows launch check::$annotation"
  exit 1
}
