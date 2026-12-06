#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$repoUrl = if ($env:HARNESS_REPO_URL) { $env:HARNESS_REPO_URL } else { 'https://github.com/FairladyZ625/harness-anything.git' }
$installRoot = if ($env:HARNESS_INSTALL_ROOT) { $env:HARNESS_INSTALL_ROOT } else { Join-Path $HOME '.local\share\harness-anything' }
$npmPrefix = if ($env:HARNESS_NPM_PREFIX) { $env:HARNESS_NPM_PREFIX } else { Join-Path $HOME '.local\share\harness-anything-npm' }
$pullMode = 'pull'
$expectedRef = ''

function Show-Usage {
  @'
Usage: install-source.ps1 [--offline|--no-pull|-Offline|-NoPull] [--ref <commit>|-Ref <commit>]

  --offline, --no-pull  Build the existing checkout without contacting the remote.
                        Fails when the checkout does not exist yet.
  --ref <commit>        Install exactly this commit. With network access, fetch it
                        and detach HEAD if needed and the checkout is clean.
  -h, --help, -Help     Show this help.
'@ | Write-Output
}

for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  switch -Regex ($arg) {
    '^(--offline|--no-pull|-Offline|-NoPull)$' { $pullMode = 'off' }
    '^(--ref|-Ref)$' {
      if ($i + 1 -ge $args.Count) {
        [Console]::Error.WriteLine('--ref requires a commit')
        exit 2
      }
      $i++
      $expectedRef = [string]$args[$i]
    }
    '^--ref=(.*)$' { $expectedRef = $Matches[1] }
    '^(-h|--help|-Help)$' {
      Show-Usage
      exit 0
    }
    default {
      Show-Usage | Out-String | ForEach-Object { [Console]::Error.Write($_) }
      [Console]::Error.WriteLine("Unknown argument: $arg")
      exit 2
    }
  }
}

function Invoke-Checked {
  param(
    [string]$FilePath,
    [string[]]$Arguments
  )
  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed ($LASTEXITCODE): $FilePath $($Arguments -join ' ')"
  }
}

function Invoke-DownloadWithRetry {
  param([string]$Label, [scriptblock]$Action)
  $delay = 1
  for ($attempt = 1; $attempt -le 4; $attempt++) {
    $output = & $Action $attempt
    $downloadExitCode = $LASTEXITCODE
    $output | Out-Host
    if ($downloadExitCode -eq 0) { return $true }
    if ($attempt -lt 4) {
      [Console]::Error.WriteLine("$Label failed. Retrying in $delay seconds (retry $attempt/3).")
      Start-Sleep -Seconds $delay
      $delay *= 2
    }
  }
  return $false
}

function Invoke-GitDownload {
  param([string]$Label, [string[]]$Arguments)
  Invoke-DownloadWithRetry $Label {
    param($attempt)
    $config = if ($attempt -gt 1) { @('-c', 'http.version=HTTP/1.1') }
    & $gitCmd.Source @config @Arguments
  }
}

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $gitCmd -or -not $nodeCmd -or -not $npmCmd) {
  [Console]::Error.WriteLine('Harness Anything requires git, Node.js 24+, and npm.')
  exit 1
}

$nodeVersionText = (& $nodeCmd.Source --version)
if ($LASTEXITCODE -ne 0 -or $nodeVersionText -notmatch '^v(\d+)\.') {
  [Console]::Error.WriteLine('Harness Anything requires Node.js 24 or newer.')
  exit 1
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 24) {
  [Console]::Error.WriteLine('Harness Anything requires Node.js 24 or newer.')
  exit 1
}

$parentDir = Split-Path -Parent $installRoot
if ($parentDir -and -not (Test-Path $parentDir)) {
  New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

if (-not (Test-Path (Join-Path $installRoot '.git'))) {
  if ($pullMode -eq 'off') {
    [Console]::Error.WriteLine("Cannot install offline: $installRoot is not a git checkout.")
    [Console]::Error.WriteLine('Run the installer once with network access, or copy an existing checkout to that path first.')
    exit 1
  }
  if (-not (Invoke-GitDownload 'Git clone' @('clone', '--', $repoUrl, $installRoot))) { exit 1 }
} elseif (($pullMode -eq 'pull') -and -not $expectedRef) {
  if (-not (Invoke-GitDownload 'Git pull' @('-C', $installRoot, 'pull', '--ff-only'))) {
    [Console]::Error.WriteLine("Cannot update $installRoot. If the source was synced another way, rerun with --offline.")
    exit 1
  }
}

Push-Location $installRoot
try {
  if ($expectedRef) {
    $expectedOutput = @(& $gitCmd.Source rev-parse --verify --quiet --end-of-options "$expectedRef^{commit}")
    $gitExitCode = $LASTEXITCODE
    $expectedSha = if ($expectedOutput.Count -gt 0) { [string]$expectedOutput[0] } else { '' }
    if ($gitExitCode -ne 0) { $expectedSha = '' }
    $actualOutput = @(& $gitCmd.Source rev-parse HEAD)
    $gitExitCode = $LASTEXITCODE
    $actualSha = if ($actualOutput.Count -gt 0) { [string]$actualOutput[0] } else { '' }
    if ($gitExitCode -ne 0 -or -not $actualSha) { throw 'Could not read the source checkout HEAD.' }
    if ($actualSha -ne $expectedSha) {
      if ($pullMode -eq 'off') {
        [Console]::Error.WriteLine("Offline install requires HEAD at $expectedRef. Current HEAD is $actualSha.")
        exit 1
      }
      $checkoutStatus = & $gitCmd.Source status --porcelain
      if ($LASTEXITCODE -ne 0) { throw 'Could not read the source checkout status.' }
      if ($checkoutStatus) {
        [Console]::Error.WriteLine("Cannot switch to ${expectedRef}: $installRoot has local changes. Commit or remove them, then retry.")
        exit 1
      }
      $fetchRef = if ($expectedSha) { $expectedSha } else { $expectedRef }
      if (Invoke-GitDownload 'Git fetch' @('fetch', '--no-tags', '--', 'origin', $fetchRef)) {
        $fetchedOutput = @(& $gitCmd.Source rev-parse --verify 'FETCH_HEAD^{commit}')
        $gitExitCode = $LASTEXITCODE
        $expectedSha = if ($fetchedOutput.Count -gt 0) { [string]$fetchedOutput[0] } else { '' }
        if ($gitExitCode -ne 0 -or -not $expectedSha) { throw 'Could not resolve the fetched commit.' }
      } else {
        if (-not (Invoke-GitDownload 'Git fetch origin/main' @('fetch', '--no-tags', '--', 'origin', 'main'))) {
          [Console]::Error.WriteLine("Could not fetch $expectedRef or origin/main.")
          exit 1
        }
        $resolvedOutput = @(& $gitCmd.Source rev-parse --verify --quiet --end-of-options "$expectedRef^{commit}")
        $gitExitCode = $LASTEXITCODE
        $expectedSha = if ($resolvedOutput.Count -gt 0) { [string]$resolvedOutput[0] } else { '' }
        if ($gitExitCode -ne 0 -or -not $expectedSha) {
          [Console]::Error.WriteLine("Commit $expectedRef is not available after fetching origin/main.")
          exit 1
        }
      }
      Invoke-Checked $gitCmd.Source @('checkout', '--detach', $expectedSha)
    }
  }

  $depsDigest = (& $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') $installRoot) | Out-String
  if ($LASTEXITCODE -ne 0) { throw 'Failed to compute dependency digest.' }
  $depsDigest = $depsDigest.Trim()
  $depsStamp = Join-Path $installRoot 'node_modules\.harness-install-deps.sha256'

  if ((Test-Path (Join-Path $installRoot 'node_modules')) -and (Test-Path $depsStamp) -and ((Get-Content $depsStamp -Raw).Trim() -eq $depsDigest)) {
    Write-Output ("Dependencies unchanged ({0}); skipping npm ci." -f $depsDigest.Substring(0, [Math]::Min(12, $depsDigest.Length)))
  } else {
    $electronBinary = Join-Path $installRoot 'node_modules\electron\dist\electron.exe'
    try {
      Import-Module (Join-Path $installRoot 'scripts\install-source-windows-preflight.psm1') -Force
      $electronProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'electron.exe'" -ErrorAction Stop)
      $electronInUse = Test-SourceElectronProcess -ElectronBinary $electronBinary -Processes $electronProcesses
    } catch {
      throw "Cannot verify whether $electronBinary is in use. Close any ha gui window and retry before dependencies are changed. $($_.Exception.Message)"
    }
    if ($electronInUse) {
      throw "Cannot reinstall dependencies while this Electron runtime is running: $electronBinary. Close the ha gui window and retry."
    }
    Write-Output 'Installing dependencies. The Electron runtime downloads separately and a first run can take several minutes; later runs reuse the caches.'
    $previousSkip = $env:ELECTRON_SKIP_BINARY_DOWNLOAD
    try {
      $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
      Invoke-Checked $npmCmd.Source @('ci', '--no-audit', '--no-fund')
    } finally {
      $env:ELECTRON_SKIP_BINARY_DOWNLOAD = $previousSkip
    }
    Set-Content -Path $depsStamp -Value "$depsDigest`n" -NoNewline -Encoding ASCII
  }

  $electronInstall = { & $nodeCmd.Source 'node_modules/electron/install.js' }
  if (-not (Invoke-DownloadWithRetry 'Electron download' $electronInstall)) {
    if ($env:ELECTRON_MIRROR -or $env:npm_config_electron_mirror -or $env:npm_package_config_electron_mirror) {
      throw 'Electron download failed with the configured mirror.'
    }
    [Console]::Error.WriteLine('Electron default download failed. Retrying with https://npmmirror.com/mirrors/electron/.')
    $previousMirror = $env:ELECTRON_MIRROR
    try {
      $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
      if (-not (Invoke-DownloadWithRetry 'Electron mirror download' $electronInstall)) {
        throw 'Electron download failed with the fallback mirror.'
      }
    } finally {
      $env:ELECTRON_MIRROR = $previousMirror
    }
  }
  # Upgrade step: daemon, CLI and GUI are built together. A running Electron window keeps the
  # bundle it started with, so `ha gui` must be restarted after this block; rebuilding only the
  # CLI leaves the old GUI contract to reject new daemon fields.
  Invoke-Checked $npmCmd.Source @('run', 'build', '-w', '@harness-anything/daemon')
  Invoke-Checked $npmCmd.Source @('run', 'build', '-w', '@harness-anything/cli')
  Invoke-Checked $npmCmd.Source @('run', 'build', '-w', '@harness-anything/gui')
  Write-Output 'Rebuilt daemon, CLI and GUI; quit any running GUI window and rerun `ha gui` to load the new bundle.'

  $verifyElectronScript = @'
const fs = require("node:fs");
const path = require("node:path");
const root = path.dirname(require.resolve("electron/package.json"));
const rel = fs.readFileSync(path.join(root, "path.txt"), "utf8").trim();
const bin = path.join(root, "dist", rel);
fs.accessSync(bin, fs.constants.X_OK);
console.log("Electron runtime: " + bin);
'@
  $verifyElectronScript | & $nodeCmd.Source -
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed ($LASTEXITCODE): electron runtime check"
  }

  $previousPrefix = $env:npm_config_prefix
  try {
    $env:npm_config_prefix = $npmPrefix
    Push-Location (Join-Path $installRoot 'packages\cli')
    try {
      Invoke-Checked $npmCmd.Source @('link')
    } finally {
      Pop-Location
    }
  } finally {
    if ($null -eq $previousPrefix) {
      Remove-Item Env:npm_config_prefix -ErrorAction SilentlyContinue
    } else {
      $env:npm_config_prefix = $previousPrefix
    }
  }

  $cliCmd = Join-Path $npmPrefix 'ha.cmd'
  $cliPs1 = Join-Path $npmPrefix 'ha.ps1'
  $cliBin = Join-Path $npmPrefix 'bin\ha'
  $cliEntry = if (Test-Path $cliCmd) {
    $cliCmd
  } elseif (Test-Path $cliPs1) {
    $cliPs1
  } elseif (Test-Path $cliBin) {
    $cliBin
  } else {
    $null
  }

  if (-not $cliEntry) {
    [Console]::Error.WriteLine("npm link did not create a CLI entry under $npmPrefix.")
    [Console]::Error.WriteLine('The build succeeded, but the printed instructions would not run; fix the npm prefix and rerun.')
    exit 1
  }

  $binDir = Split-Path -Parent $cliEntry
  Write-Output ""
  Write-Output "Installed source CLI at $installRoot"
  Write-Output "CLI entry: $cliEntry"
  Write-Output "Next: & `"$cliEntry`" --version"
  Write-Output "Run: & `"$cliEntry`" edge join <invite-link>"
  Write-Output "GUI: & `"$cliEntry`" gui"
  Write-Output "GUI headless check: cd `"$installRoot`"; npm run smoke:gui:headless"
  Write-Output '# To use `ha` in new PowerShell terminals, add this line to your $PROFILE:'
  Write-Output "`$env:PATH = `"$binDir;`$env:PATH`""
} finally {
  Pop-Location
}
