# Checks that the built NSIS installer and the MSI package both contain the
# app exe and the bundled `server` folder (node.exe, the built server, the
# built UI and the server dependencies). Runs on the windows-latest release job.
# It also compares the shipped template list with the installed list for a
# fresh per-user install in %LOCALAPPDATA%\Anvil and for an update over an
# older partial install (/S /UPDATE).
#
# Failures are written as ::error:: annotations so the exact reason is visible
# from the checks API, not only in the step log.
$ErrorActionPreference = "Stop"

$bundle = "src-tauri/target/release/bundle"
# Files relative to the `server` folder.
$required = @(
  "node.exe",
  "dist-server/server/index.js",
  "web/dist/index.html",
  "web/dist/shell.html",
  "node_modules/@modelcontextprotocol/sdk/package.json",
  "templates/example-tool.ts",
  "templates/project/vitest.config.ts"
)

# Every file under the repo `templates` tree must be in `server/templates` too.
$repoTemplates = (Resolve-Path "templates").Path
$repoTemplateFiles = @(Get-ChildItem $repoTemplates -Recurse -File -Force | ForEach-Object {
  $_.FullName.Substring($repoTemplates.Length + 1).Replace("\", "/")
})
if ($repoTemplateFiles -notcontains "project/vitest.config.ts" -or $repoTemplateFiles -notcontains "example-tool.ts") {
  Write-Host "::error title=Installer server folder check::The repo templates folder is missing example-tool.ts or project/vitest.config.ts"
  throw "The repo templates folder is missing example-tool.ts or project/vitest.config.ts"
}

function Describe([string]$dir) {
  if (-not (Test-Path $dir)) { return "$dir (missing)" }
  $items = Get-ChildItem $dir -Force -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object { $_.Name }
  return "$dir => [$($items -join ', ')]"
}

function Fail([string]$message) {
  Write-Host "::error title=Installer server folder check::$message"
  throw $message
}

# `$appRoot` is the folder that holds Anvil.exe and the `server` folder.
function Test-ServerFolder([string]$appRoot, [string]$label) {
  if (-not (Test-Path -PathType Leaf (Join-Path $appRoot "Anvil.exe"))) {
    Fail "$label ($appRoot) has no Anvil.exe. Top level: [$(Describe $appRoot)]"
  }
  $server = Join-Path $appRoot "server"
  if (-not (Test-Path -PathType Container $server)) {
    Fail "$label ($appRoot) has no server folder. Top level: [$(Describe $appRoot)]"
  }
  foreach ($rel in $required) {
    $path = Join-Path $server $rel
    if (-not (Test-Path -PathType Leaf $path)) {
      Fail "$label ($server) does not contain server/$rel. Server folder: [$(Describe $server)]"
    }
  }
  $templates = Join-Path $server "templates"
  if (-not (Test-Path -PathType Container $templates)) {
    Fail "$label ($server) has no server/templates folder. Server folder: [$(Describe $server)]"
  }
  foreach ($rel in $repoTemplateFiles) {
    $path = Join-Path $templates $rel
    if (-not (Test-Path -PathType Leaf $path)) {
      Fail "$label ($server) is missing server/templates/$rel. Installed templates: [$(Describe $templates)]"
    }
  }
  $installedTemplates = @(Get-ChildItem $templates -Recurse -File -Force | ForEach-Object {
    $_.FullName.Substring($templates.Length + 1).Replace("\", "/")
  })
  $extra = @($installedTemplates | Where-Object { $repoTemplateFiles -notcontains $_ })
  if ($extra.Count -gt 0) {
    Fail "$label has unexpected files in server/templates: [$($extra -join ', ')]"
  }
  Write-Host "OK $label contains all $($repoTemplateFiles.Count) template files in server/templates (including example-tool.ts and project/vitest.config.ts)"
  Write-Host "OK $label contains Anvil.exe and the server folder ($($required.Count) files checked) at $appRoot"
}

try {
  $setup = Get-ChildItem "$bundle/nsis/*.exe" | Select-Object -First 1
  $msi = Get-ChildItem "$bundle/msi/*.msi" | Select-Object -First 1
  if (-not $setup) { Fail "No NSIS installer found under $bundle/nsis" }
  if (-not $msi) { Fail "No MSI package found under $bundle/msi" }
  Write-Host "NSIS installer: $($setup.FullName)"
  Write-Host "MSI package: $($msi.FullName)"

  # 1. NSIS installer: fresh silent per-user install into the real default folder
  #    %LOCALAPPDATA%\Anvil (no /D), then compare the full shipped template list.
  $defaultDir = Join-Path $env:LOCALAPPDATA "Anvil"
  Remove-Item -Recurse -Force $defaultDir -ErrorAction SilentlyContinue
  $proc = Start-Process $setup.FullName -ArgumentList "/S" -Wait -PassThru
  Write-Host "NSIS fresh install exit code: $($proc.ExitCode)"
  if ($proc.ExitCode -ne 0) { Fail "The NSIS fresh install failed with exit code $($proc.ExitCode)" }
  if (-not (Test-Path -PathType Leaf (Join-Path $defaultDir "Anvil.exe"))) {
    $searchDirs = @(
      $defaultDir,
      (Join-Path $env:LOCALAPPDATA "Programs\Anvil"),
      (Join-Path $env:ProgramFiles "Anvil")
    )
    $seen = ($searchDirs | ForEach-Object { Describe $_ }) -join "; "
    Fail "The fresh NSIS install did not put Anvil.exe in $defaultDir. Checked: $seen"
  }
  Write-Host "NSIS fresh install folder: $defaultDir"
  Test-ServerFolder $defaultDir "The fresh NSIS install"

  # 1b. Update over an older partial install: delete shipped template files, then
  #     run the same silent update command the app uses (/S /UPDATE). The installed
  #     template list must again equal the shipped list with no missing files.
  $partialFiles = @("project/vitest.config.ts", "project/Dockerfile.tpl")
  foreach ($rel in $partialFiles) {
    if ($repoTemplateFiles -contains $rel) {
      Remove-Item -Force (Join-Path $defaultDir "server/templates/$rel") -ErrorAction SilentlyContinue
    }
  }
  if (Test-Path (Join-Path $defaultDir "server/templates/project/vitest.config.ts")) {
    Fail "Could not simulate an older partial install: project/vitest.config.ts was not removed before the update"
  }
  $proc = Start-Process $setup.FullName -ArgumentList "/S", "/UPDATE" -Wait -PassThru
  Write-Host "NSIS update exit code: $($proc.ExitCode)"
  if ($proc.ExitCode -ne 0) { Fail "The NSIS update over an older install failed with exit code $($proc.ExitCode)" }
  Test-ServerFolder $defaultDir "The NSIS update over an older install"

  # 2. MSI package: administrative install extracts the payload without installing it.
  $msiDir = Join-Path $env:RUNNER_TEMP "anvil-msi-check"
  Remove-Item -Recurse -Force $msiDir -ErrorAction SilentlyContinue
  $proc = Start-Process msiexec.exe -ArgumentList "/a", "`"$($msi.FullName)`"", "/qn", "TARGETDIR=`"$msiDir`"" -Wait -PassThru
  Write-Host "MSI administrative install exit code: $($proc.ExitCode)"
  if ($proc.ExitCode -ne 0) { Fail "MSI administrative install failed with exit code $($proc.ExitCode)" }
  $msiExe = Get-ChildItem $msiDir -Recurse -Filter "Anvil.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $msiExe) {
    Fail "The MSI payload does not contain Anvil.exe. Extracted: $(Describe $msiDir)"
  }
  Write-Host "MSI payload app folder: $($msiExe.DirectoryName)"
  Test-ServerFolder $msiExe.DirectoryName "The MSI payload"
  Write-Host "VERIFY INSTALLERS PASSED: fresh NSIS install, NSIS update over an older partial install and MSI payload all contain Anvil.exe, the server folder and all $($repoTemplateFiles.Count) files of the project templates tree under server/templates."
} catch {
  Write-Host "VERIFY INSTALLERS FAILED: $($_.Exception.Message)"
  exit 1
}
