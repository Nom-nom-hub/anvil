# Windows launch check for the Anvil desktop shell.
#
# Starts the built portable Anvil.exe, reads the port the shell logs to
# %USERPROFILE%\Anvil\logs\backend.log, waits for http://127.0.0.1:<port>/api/health
# to answer ok=true, checks that the server resolved its project templates from
# its own code folder (portable\server\templates) and that every repo template
# file is there, checks that the window is open, maximized, has an Anvil title
# and went to the app, checks that the served app bundle renders the toolbar,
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

# Win32 helper to prove that the main window opened maximized.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AnvilWindowCheck {
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
}
"@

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
  $lastHealth = $null
  while ((Get-Date) -lt $healthDeadline) {
    if ($proc.HasExited) { break }
    try {
      $response = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 3
      $lastBody = $response.Content.Trim()
      $lastHealth = $lastBody | ConvertFrom-Json -ErrorAction SilentlyContinue
      if ($response.StatusCode -eq 200 -and $lastHealth -and $lastHealth.ok -eq $true) { $healthy = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  if (-not $healthy) {
    if (Test-Path $log) { Write-Host "--- backend.log ---"; Get-Content $log -Tail 80 }
    throw "The backend on port $port did not answer /api/health with ok=true within 180 seconds. Last answer: '$lastBody'."
  }
  Write-Host "Health check on port $port answered: $lastBody"

  # 3b. The server must resolve the project templates from its own code folder,
  #     and every file of the repo templates tree must be in portable\server\templates.
  if (-not $lastHealth.templates) {
    throw "GET /api/health has no templates field. Last answer: '$lastBody'."
  }
  $tpl = $lastHealth.templates
  if ($tpl.ok -ne $true) {
    throw "The server did not find its project templates: templates.ok=false, missing: [$($tpl.missing -join ', ')], path: $($tpl.path)"
  }
  $expectedTemplates = [System.IO.Path]::GetFullPath((Join-Path $portable "server\templates"))
  $resolvedTemplates = [System.IO.Path]::GetFullPath([string]$tpl.path)
  if ($resolvedTemplates -ne $expectedTemplates) {
    throw "The server resolved templates to '$resolvedTemplates', expected '$expectedTemplates'."
  }
  $repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
  $repoTemplates = Join-Path $repo "templates"
  $repoTemplateFiles = @(Get-ChildItem $repoTemplates -Recurse -File -Force | ForEach-Object {
    $_.FullName.Substring($repoTemplates.Length + 1).Replace("\", "/")
  })
  if ($repoTemplateFiles -notcontains "project/vitest.config.ts" -or $repoTemplateFiles -notcontains "example-tool.ts") {
    throw "The repo templates folder is missing example-tool.ts or project/vitest.config.ts."
  }
  foreach ($rel in $repoTemplateFiles) {
    $path = Join-Path $expectedTemplates $rel
    if (-not (Test-Path -PathType Leaf $path)) {
      $seenTemplates = @(Get-ChildItem $expectedTemplates -Recurse -File -Force -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object { $_.FullName.Substring($expectedTemplates.Length + 1) }) -join ', '
      throw "The portable server folder is missing server/templates/$rel. Found: [$seenTemplates]"
    }
  }
  if ([int]$tpl.files -ne $repoTemplateFiles.Count) {
    throw "Health says templates.files=$($tpl.files) but the repo templates tree has $($repoTemplateFiles.Count) files under '$expectedTemplates'."
  }
  if (@($tpl.missing).Count -gt 0) {
    throw "Health says templates.missing is not empty: [$($tpl.missing -join ', ')]."
  }
  Write-Host "Templates check PASSED: /api/health resolved templates to $resolvedTemplates (the server's own server\templates folder) with $($tpl.files) files; all $($repoTemplateFiles.Count) repo template files exist there, including example-tool.ts and project/vitest.config.ts."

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
  # The page sets the real OS title to "Anvil — new server" once the toolbar UI is rendered.
  $title = ""
  $titleDeadline = (Get-Date).AddSeconds(25)
  while ((Get-Date) -lt $titleDeadline) {
    if ($proc.HasExited) { break }
    $proc.Refresh()
    $title = $proc.MainWindowTitle
    if ($title -and $title -like "Anvil*" -and $title -match "new server") { break }
    Start-Sleep -Milliseconds 300
  }
  if (-not $title) {
    throw "Anvil.exe is running but Windows does not report a window for it, so no WebView2 window opened."
  }
  if ($title -notlike "Anvil*") {
    throw "The window title is '$title', expected it to start with 'Anvil'."
  }
  if ($title -notmatch "new server") {
    throw "The window title stayed '$title'; the app page did not render the toolbar."
  }
  $proc.Refresh()
  if (-not [AnvilWindowCheck]::IsZoomed($proc.MainWindowHandle)) {
    throw "The Anvil window is open (title '$title') but it is not maximized."
  }
  Write-Host "Window is open, maximized, title: '$title'"

  # 4b. The served app page must be the toolbar UI: plain-text tabs, no fake title bar, no sidebar.
  $index = Invoke-WebRequest -Uri "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 10
  $html = [string]$index.Content
  $scriptSrcs = @([regex]::Matches($html, 'src="(/assets/[^"]+\.js)"') | ForEach-Object { $_.Groups[1].Value })
  if ($scriptSrcs.Count -eq 0) { throw "The app page at / does not load a script bundle. HTML: $($html.Substring(0, [Math]::Min(300, $html.Length)))" }
  $bundleText = ""
  foreach ($src in $scriptSrcs) {
    $bundleText += [string](Invoke-WebRequest -Uri "http://127.0.0.1:$port$src" -UseBasicParsing -TimeoutSec 15).Content
  }
  foreach ($label in @("New server", "Servers", "Tools", "Inspector", "Package", "Model API")) {
    if ($bundleText -notmatch [regex]::Escape($label)) { throw "The app bundle does not contain the toolbar tab text '$label'." }
  }
  if ($bundleText -notmatch "Main navigation") { throw "The app bundle does not contain the toolbar navigation (aria-label 'Main navigation')." }
  if ($bundleText -match 'tb-controls|side-foot|model-chip|nav-btn') { throw "The app bundle still contains the old fake title bar or sidebar styles." }
  Write-Host "Toolbar check PASSED: the served app bundle renders the toolbar tabs (New server, Servers, Tools, Inspector & tests, Package, Model API) and has no fake title bar or sidebar."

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
  Write-Host "LAUNCH CHECK PASSED: Anvil.exe opened a maximized window titled '$title', the backend on port $port answered ok=true and resolved all $($tpl.files) project template files from its own server\templates folder, the window went to the local app, the toolbar UI rendered with no fake title bar or sidebar, and the app closed cleanly."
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
