# Checks that the built NSIS installer and the MSI package both contain the
# bundled `server` folder (node.exe, the built server, the built UI and the
# server dependencies). Runs on the windows-latest release job.
#
# Failures are written as ::error:: annotations so the exact reason is visible
# from the checks API, not only in the step log.
$ErrorActionPreference = "Stop"

$bundle = "src-tauri/target/release/bundle"
$required = @(
  "server/node.exe",
  "server/dist-server/server/index.js",
  "server/web/dist/index.html",
  "server/web/dist/shell.html",
  "server/node_modules/@modelcontextprotocol/sdk/package.json"
)

function Describe([string]$dir) {
  if (-not (Test-Path $dir)) { return "$dir (missing)" }
  $items = Get-ChildItem $dir -Force -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object { $_.Name }
  return "$dir => [$($items -join ', ')]"
}

function Fail([string]$message) {
  Write-Host "::error title=Installer server folder check::$message"
  throw $message
}

function Test-ServerFolder([string]$root, [string]$label) {
  foreach ($rel in $required) {
    $path = Join-Path $root $rel
    if (-not (Test-Path -PathType Leaf $path)) {
      Fail "$label ($root) does not contain $rel. Top level: [$(Describe $root)]"
    }
  }
  Write-Host "OK $label contains the server folder ($($required.Count) files checked) at $root"
}

try {
  $setup = Get-ChildItem "$bundle/nsis/*.exe" | Select-Object -First 1
  $msi = Get-ChildItem "$bundle/msi/*.msi" | Select-Object -First 1
  if (-not $setup) { Fail "No NSIS installer found under $bundle/nsis" }
  if (-not $msi) { Fail "No MSI package found under $bundle/msi" }
  Write-Host "NSIS installer: $($setup.FullName)"
  Write-Host "MSI package: $($msi.FullName)"

  # 1. NSIS installer: silent per-user install, then locate Anvil.exe.
  $nsisDir = Join-Path $env:RUNNER_TEMP "anvil-nsis-check"
  Remove-Item -Recurse -Force $nsisDir -ErrorAction SilentlyContinue
  $proc = Start-Process $setup.FullName -ArgumentList "/S", "/D=$nsisDir" -Wait -PassThru
  Write-Host "NSIS installer exit code: $($proc.ExitCode)"
  $searchDirs = @(
    $nsisDir,
    (Join-Path $env:LOCALAPPDATA "Anvil"),
    (Join-Path $env:LOCALAPPDATA "Programs\Anvil"),
    (Join-Path $env:ProgramFiles "Anvil")
  )
  $nsisExe = $null
  foreach ($dir in $searchDirs) {
    if ($nsisExe) { break }
    if (Test-Path $dir) {
      $nsisExe = Get-ChildItem $dir -Recurse -Filter "Anvil.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    }
  }
  if (-not $nsisExe) {
    $seen = ($searchDirs | ForEach-Object { Describe $_ }) -join "; "
    Fail "The NSIS installer did not put Anvil.exe on disk. Checked: $seen"
  }
  Write-Host "NSIS install folder: $($nsisExe.DirectoryName)"
  Test-ServerFolder $nsisExe.DirectoryName "The NSIS install"

  # 2. MSI package: administrative install extracts the payload without installing it.
  $msiDir = Join-Path $env:RUNNER_TEMP "anvil-msi-check"
  Remove-Item -Recurse -Force $msiDir -ErrorAction SilentlyContinue
  $proc = Start-Process msiexec.exe -ArgumentList "/a", "`"$($msi.FullName)`"", "/qn", "TARGETDIR=`"$msiDir`"" -Wait -PassThru
  Write-Host "MSI administrative install exit code: $($proc.ExitCode)"
  if ($proc.ExitCode -ne 0) { Fail "MSI administrative install failed with exit code $($proc.ExitCode)" }
  $msiNode = Get-ChildItem $msiDir -Recurse -Filter "node.exe" -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq "server" } | Select-Object -First 1
  if (-not $msiNode) {
    Fail "The MSI payload does not contain server\node.exe. Extracted: $(Describe $msiDir)"
  }
  Write-Host "MSI payload server folder: $($msiNode.DirectoryName)"
  Test-ServerFolder $msiNode.DirectoryName "The MSI payload"
  Write-Host "VERIFY INSTALLERS PASSED: NSIS install and MSI payload both contain the server folder."
} catch {
  Write-Host "VERIFY INSTALLERS FAILED: $($_.Exception.Message)"
  exit 1
}
