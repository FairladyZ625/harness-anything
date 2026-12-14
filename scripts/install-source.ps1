#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$repoUrl = if ($env:HARNESS_REPO_URL) { $env:HARNESS_REPO_URL } else { 'https://github.com/FairladyZ625/harness-anything.git' }
$installRoot = if ($env:HARNESS_INSTALL_ROOT) { $env:HARNESS_INSTALL_ROOT } else { Join-Path $HOME '.local\share\harness-anything' }
$npmPrefix = if ($env:HARNESS_NPM_PREFIX) { $env:HARNESS_NPM_PREFIX } else { Join-Path $HOME '.local\share\harness-anything-npm' }
$pullMode = 'pull'
$expectedRef = ''
$forceDeps = $env:HARNESS_INSTALL_FORCE_DEPS -eq '1'

function Show-Usage {
  @'
Usage: install-source.ps1 [--offline|--no-pull|-Offline|-NoPull] [--ref <commit>|-Ref <commit>] [--force-deps]

  --offline, --no-pull  Build the existing checkout without contacting the remote.
                        Fails when the checkout does not exist yet.
  --ref <commit>        Install exactly this commit. With network access, fetch it
                        and detach HEAD if needed and the checkout is clean.
  --force-deps          Reinstall dependencies even when the cache key matches.
  -h, --help, -Help     Show this help.
'@ | Write-Output
}

for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  switch -Regex ($arg) {
    '^(--offline|--no-pull|-Offline|-NoPull)$' { $pullMode = 'off' }
    '^--force-deps$' { $forceDeps = $true }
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

function ConvertTo-PowerShellSingleQuotedLiteral {
  param([Parameter(Mandatory = $true)][string]$Value)
  return "'" + $Value.Replace("'", "''") + "'"
}

function Resolve-NativeNodeExecutable {
  param([Parameter(Mandatory = $true)][string]$CommandPath)
  if ($CommandPath -match '\.(cmd|bat)$') {
    $sibling = Join-Path (Split-Path -Parent $CommandPath) 'node.exe'
    if (Test-Path -LiteralPath $sibling) { return $sibling }
  }
  return $CommandPath
}

function Resolve-CliPackageName {
  param([Parameter(Mandatory = $true)][string]$InstallRoot)
  $pkgJsonPath = Join-Path $InstallRoot 'packages\cli\package.json'
  if (-not (Test-Path -LiteralPath $pkgJsonPath -PathType Leaf)) {
    throw "CLI package manifest is missing: $pkgJsonPath"
  }
  $pkg = Get-Content -LiteralPath $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $pkgName = if ($null -ne $pkg -and $null -ne $pkg.PSObject.Properties['name']) { [string]$pkg.name } else { '' }
  $pkgName = $pkgName.Trim()
  if (-not $pkgName) {
    throw "CLI package manifest does not declare a package name: $pkgJsonPath"
  }
  return $pkgName
}

function Get-NpmCmdShimTarget {
  param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content)
  $normalized = $Content
  if ($normalized.Length -gt 0 -and $normalized[0] -eq [char]0xFEFF) {
    $normalized = $normalized.Substring(1)
  }
  $match = [regex]::Match($normalized, '"[$]basedir[/]([^"]+?)"\s+[$]args')
  if (-not $match.Success) {
    return $null
  }
  return $match.Groups[1].Value
}

function Test-PackageNpmCmdShim {
  param(
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content,
    [Parameter(Mandatory = $true)][string]$NpmPrefix,
    [Parameter(Mandatory = $true)][string]$PackageName
  )
  $normalized = $Content
  if ($normalized.Length -gt 0 -and $normalized[0] -eq [char]0xFEFF) {
    $normalized = $normalized.Substring(1)
  }
  $normalized = ($normalized -replace "`r`n", "`n") -replace "`n+$", ''

  $header = @'
#!/usr/bin/env pwsh
\$basedir=Split-Path \$MyInvocation\.MyCommand\.Definition -Parent

\$exe=""
if \(\$PSVersionTable\.PSVersion -lt "6\.0" -or \$IsWindows\) \{
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  \$exe="\.exe"
\}
'@ -replace "`r`n", "`n"

  $prog = '(?<prog>[A-Za-z0-9._/-]+)'
  $mid = '(?<mid>[^\S\r\n]+(?:[A-Za-z0-9._=:/+-]+(?:[^\S\r\n]+[A-Za-z0-9._=:/+-]+)*[^\S\r\n]+)?)'
  $target = '(?<target>[^"\r\n$`]+)'

  $bodies = @(
    @'
\$ret=0
if \(Test-Path "\$basedir/__PROG__\$exe"\) \{
  # Support pipeline input
  if \(\$MyInvocation\.ExpectingInput\) \{
    \$input \| & "\$basedir/\k<prog>\$exe"__MID__"\$basedir/__TARGET__" \$args
  \} else \{
    & "\$basedir/\k<prog>\$exe"\k<mid>"\$basedir/\k<target>" \$args
  \}
  \$ret=\$LASTEXITCODE
\} else \{
  # Support pipeline input
  if \(\$MyInvocation\.ExpectingInput\) \{
    \$input \| & "\k<prog>\$exe"\k<mid>"\$basedir/\k<target>" \$args
  \} else \{
    & "\k<prog>\$exe"\k<mid>"\$basedir/\k<target>" \$args
  \}
  \$ret=\$LASTEXITCODE
\}
exit \$ret
'@
    @'
\$ret=0
if \(Test-Path "\$basedir/__PROG__\$exe"\) \{
  & "\$basedir/\k<prog>\$exe"__MID__"\$basedir/__TARGET__" \$args
  \$ret=\$LASTEXITCODE
\} else \{
  & "\k<prog>\$exe"\k<mid>"\$basedir/\k<target>" \$args
  \$ret=\$LASTEXITCODE
\}
exit \$ret
'@
    @'
# Support pipeline input
if \(\$MyInvocation\.ExpectingInput\) \{
  \$input \| & "\$basedir/__TARGET__"[^\S\r\n]+\$args
\} else \{
  & "\$basedir/\k<target>"[^\S\r\n]+\$args
\}
exit \$LASTEXITCODE
'@
    @'
& "\$basedir/__TARGET__"[^\S\r\n]+\$args
exit \$LASTEXITCODE
'@
  )

  $matchedTarget = $null
  foreach ($body in $bodies) {
    $normalizedBody = ($body -replace "`r`n", "`n").TrimEnd("`n")
    $pattern = '\A' + $header + "`n" + $normalizedBody.Replace('__PROG__', $prog).Replace('__MID__', $mid).Replace('__TARGET__', $target) + '\z'
    $match = [regex]::Match($normalized, $pattern, [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
    if ($match.Success) {
      $matchedTarget = $match.Groups['target'].Value
      break
    }
  }
  if (-not $matchedTarget) {
    return $false
  }
  $normalizedTarget = $matchedTarget -replace '/', '\'
  if ([System.IO.Path]::IsPathRooted($normalizedTarget)) {
    return $false
  }
  try {
    $prefixFull = [System.IO.Path]::GetFullPath($NpmPrefix).TrimEnd('\', '/')
    $pkgDirFull = [System.IO.Path]::GetFullPath((Join-Path $prefixFull ('node_modules\' + ($PackageName -replace '/', '\')))).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    $candidateFull = [System.IO.Path]::GetFullPath((Join-Path $prefixFull $normalizedTarget))
    return $candidateFull.StartsWith($pkgDirFull, [System.StringComparison]::OrdinalIgnoreCase)
  } catch {
    return $false
  }
}

function Test-GeneratedNativeHaShim {
  param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content)
  $normalized = $Content
  if ($normalized.Length -gt 0 -and $normalized[0] -eq [char]0xFEFF) {
    $normalized = $normalized.Substring(1)
  }
  foreach ($line in ($normalized -split "`r?`n")) {
    if ($line -eq '# Native PowerShell shim generated by scripts/install-source.ps1.') {
      return $true
    }
  }
  return $false
}

# ha.cmd keeps working for cmd.exe. PowerShell callers use this shim, which
# rehydrates $args from UTF-8 JSON. Splatting @args onto node.exe truncates at
# the first CR/LF because the Windows command line parser treats them as
# delimiters even inside quotes.
function Write-NativeHaShim {
  param(
    [Parameter(Mandatory = $true)][string]$ShimPath,
    [Parameter(Mandatory = $true)][string]$NodePath,
    [Parameter(Mandatory = $true)][string]$EntryPath,
    [Parameter(Mandatory = $true)][string]$BootstrapPath,
    [Parameter(Mandatory = $true)][string]$NpmCmdShimTarget
  )
  $nodeLiteral = ConvertTo-PowerShellSingleQuotedLiteral $NodePath
  $entryLiteral = ConvertTo-PowerShellSingleQuotedLiteral $EntryPath
  $bootstrapLiteral = ConvertTo-PowerShellSingleQuotedLiteral $BootstrapPath
  $shimTargetLine = '# npm-cmd-shim-target: "$basedir/' + $NpmCmdShimTarget + '" $args'
  $lines = @(
    '#Requires -Version 5.1'
    '# Native PowerShell shim generated by scripts/install-source.ps1.'
    $shimTargetLine
    '# $args is the full argument vector. It is rehydrated from UTF-8 JSON because'
    '# the Windows command line splits on CR/LF even inside quotes, so splatting'
    '# @args onto node.exe would truncate multiline --prompt and --message values.'
    '$ErrorActionPreference = ''Continue'''
    '$PSNativeCommandUseErrorActionPreference = $false'
    "`$node = $nodeLiteral"
    "`$entry = $entryLiteral"
    "`$bootstrap = $bootstrapLiteral"
    '$argFile = Join-Path ([System.IO.Path]::GetTempPath()) (''ha-argv-'' + [guid]::NewGuid().ToString(''n'') + ''.json'')'
    '$code = 1'
    'try {'
    '  $list = New-Object System.Collections.Generic.List[string]'
    '  foreach ($argument in $args) { [void]$list.Add([string]$argument) }'
    '  $json = ConvertTo-Json -InputObject $list -Compress'
    '  $utf8 = New-Object System.Text.UTF8Encoding $false'
    '  [System.IO.File]::WriteAllText($argFile, $json, $utf8)'
    '  $env:HA_NATIVE_ARGV_FILE = $argFile'
    '  $env:HA_NATIVE_ENTRY = $entry'
    '  & $node $bootstrap'
    '  if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE } else { $code = 0 }'
    '} finally {'
    '  Remove-Item -LiteralPath $argFile -Force -ErrorAction SilentlyContinue'
    '  Remove-Item Env:HA_NATIVE_ARGV_FILE -ErrorAction SilentlyContinue'
    '  Remove-Item Env:HA_NATIVE_ENTRY -ErrorAction SilentlyContinue'
    '}'
    'exit $code'
  )
  $utf8Bom = New-Object System.Text.UTF8Encoding $true
  [System.IO.File]::WriteAllText($ShimPath, (($lines -join "`r`n") + "`r`n"), $utf8Bom)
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

  Get-ChildItem -LiteralPath $installRoot -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like '.harness-npm-staging-*' -or $_.Name -like '.harness-node_modules-old-*' -or $_.Name -like 'node_modules.old.*' } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }

  $depsDigest = (& $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') $installRoot) | Out-String
  if ($LASTEXITCODE -ne 0) { throw 'Failed to compute dependency digest.' }
  $depsDigest = $depsDigest.Trim()
  $depsStamp = Join-Path $installRoot 'node_modules\.harness-install-deps.sha256'

  $skipNpmCi = $false
  if (-not $forceDeps -and (Test-Path (Join-Path $installRoot 'node_modules\.package-lock.json')) -and (Test-Path (Join-Path $installRoot 'node_modules\typescript\bin\tsc')) -and (Test-Path (Join-Path $installRoot 'node_modules\electron\install.js')) -and (Test-Path $depsStamp) -and ((Get-Content $depsStamp -Raw).Trim() -eq $depsDigest)) {
    Write-Output ("Dependencies unchanged ({0}); skipping npm ci." -f $depsDigest.Substring(0, [Math]::Min(12, $depsDigest.Length)))
    $skipNpmCi = $true
  } elseif (-not $forceDeps) {
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') '--verify-installed' $installRoot 2>$null | Out-Null
    } finally {
      $ErrorActionPreference = $previousErrorAction
    }
    if ($LASTEXITCODE -eq 0) {
      Set-Content -Path $depsStamp -Value "$depsDigest`n" -NoNewline -Encoding ASCII
      Write-Output ("Dependencies unchanged ({0}); skipping npm ci." -f $depsDigest.Substring(0, [Math]::Min(12, $depsDigest.Length)))
      $skipNpmCi = $true
    }
  }

  if (-not $skipNpmCi) {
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
    Write-Output 'Installing dependencies in an isolated staging directory. The Electron runtime downloads separately and a first run can take several minutes; later runs reuse the caches.'
    $stagingDir = Join-Path $installRoot ('.harness-npm-staging-' + $PID + '-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
    $liveNodeModules = Join-Path $installRoot 'node_modules'
    $oldBackup = Join-Path $stagingDir 'node_modules.old'
    $swapCommitted = $false
    New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
    try {
      & $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') '--prepare-staging' $installRoot $stagingDir
      if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare isolated npm staging directory.' }

      $previousSkip = $env:ELECTRON_SKIP_BINARY_DOWNLOAD
      Push-Location $stagingDir
      try {
        $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
        Invoke-Checked $npmCmd.Source @('ci', '--no-audit', '--no-fund')
      } finally {
        Pop-Location
        $env:ELECTRON_SKIP_BINARY_DOWNLOAD = $previousSkip
      }

      & $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') '--verify-installed' $stagingDir
      if ($LASTEXITCODE -ne 0) { throw 'Staged npm ci failed dependency verification.' }

      $stagedNodeModules = Join-Path $stagingDir 'node_modules'
      Set-Content -Path (Join-Path $stagedNodeModules '.harness-install-deps.sha256') -Value "$depsDigest`n" -NoNewline -Encoding ASCII

      if (Test-Path -LiteralPath $liveNodeModules) {
        Move-Item -LiteralPath $liveNodeModules -Destination $oldBackup
      }
      try {
        Move-Item -LiteralPath $stagedNodeModules -Destination $liveNodeModules
        $swapCommitted = $true
      } catch {
        if ((Test-Path -LiteralPath $oldBackup) -and -not (Test-Path -LiteralPath $liveNodeModules)) {
          Move-Item -LiteralPath $oldBackup -Destination $liveNodeModules -ErrorAction SilentlyContinue
        }
        throw
      }

      & $nodeCmd.Source (Join-Path $installRoot 'scripts\install-source-dependency-digest.mjs') '--repair-workspace-links' $installRoot
      if ($LASTEXITCODE -ne 0) { throw 'Failed to repair workspace links after swapping node_modules.' }
    } finally {
      if (-not $swapCommitted -and (Test-Path -LiteralPath $oldBackup) -and -not (Test-Path -LiteralPath $liveNodeModules)) {
        Move-Item -LiteralPath $oldBackup -Destination $liveNodeModules -ErrorAction SilentlyContinue
      }
      Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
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

  $cliPackageName = Resolve-CliPackageName -InstallRoot $installRoot
  $cliCmd = Join-Path $npmPrefix 'ha.cmd'
  $cliPs1 = Join-Path $npmPrefix 'ha.ps1'
  $cliBin = Join-Path $npmPrefix 'bin\ha'
  $cliJs = Join-Path $installRoot 'packages\cli\dist\cli\src\index.js'
  $argvBootstrap = Join-Path $installRoot 'scripts\ha-ps-native-bootstrap.mjs'

  $shimBackup = $null
  $shimCommitted = $false
  if (Test-Path -LiteralPath $cliPs1) {
    if (-not (Test-Path -LiteralPath $cliPs1 -PathType Leaf)) {
      [Console]::Error.WriteLine("Refusing to overwrite existing non-file entry at $cliPs1. Remove or relocate it manually and rerun.")
      exit 1
    }
    $existingPs1Content = [System.IO.File]::ReadAllText($cliPs1, [System.Text.Encoding]::UTF8)
    if (Test-GeneratedNativeHaShim -Content $existingPs1Content) {
      $shimBackup = "$cliPs1.bak.$PID.$([guid]::NewGuid().ToString('n').Substring(0, 8))"
      Move-Item -LiteralPath $cliPs1 -Destination $shimBackup -Force
    } elseif (-not (Test-PackageNpmCmdShim -Content $existingPs1Content -NpmPrefix $npmPrefix -PackageName $cliPackageName)) {
      [Console]::Error.WriteLine("Refusing to overwrite existing third-party $cliPs1 (neither generated by scripts/install-source.ps1 nor an npm shim for $cliPackageName).")
      exit 1
    }
  }

  try {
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

    if (-not (Test-Path -LiteralPath $cliJs)) {
      [Console]::Error.WriteLine("CLI build did not produce $cliJs.")
      exit 1
    }
    if (-not (Test-Path -LiteralPath $argvBootstrap)) {
      [Console]::Error.WriteLine("CLI argv bootstrap is missing: $argvBootstrap.")
      exit 1
    }
    $npmCmdShimTarget = "node_modules/$cliPackageName/dist/cli/src/index.js"
    if (Test-Path -LiteralPath $cliPs1 -PathType Leaf) {
      $linkedPs1Content = [System.IO.File]::ReadAllText($cliPs1, [System.Text.Encoding]::UTF8)
      $extractedTarget = Get-NpmCmdShimTarget -Content $linkedPs1Content
      if ($extractedTarget) {
        $npmCmdShimTarget = $extractedTarget -replace '\\', '/'
      }
    }
    Write-NativeHaShim -ShimPath $cliPs1 -NodePath (Resolve-NativeNodeExecutable $nodeCmd.Source) -EntryPath $cliJs -BootstrapPath $argvBootstrap -NpmCmdShimTarget $npmCmdShimTarget
    $shimCommitted = $true
  } catch {
    if (-not $shimCommitted -and $shimBackup -and (Test-Path -LiteralPath $shimBackup)) {
      Move-Item -LiteralPath $shimBackup -Destination $cliPs1 -Force
    }
    throw
  } finally {
    if (-not $shimCommitted -and $shimBackup -and (Test-Path -LiteralPath $shimBackup)) {
      Move-Item -LiteralPath $shimBackup -Destination $cliPs1 -Force
    }
    if ($shimCommitted -and $shimBackup -and (Test-Path -LiteralPath $shimBackup)) {
      Remove-Item -LiteralPath $shimBackup -Force -ErrorAction SilentlyContinue
    }
  }
  # PowerShell follows the printed entry. ha.cmd stays on disk for cmd.exe.
  $cliEntry = $cliPs1

  $binDir = Split-Path -Parent $cliEntry
  Write-Output ""
  Write-Output "Installed source CLI at $installRoot"
  Write-Output "CLI entry: $cliEntry"
  if (Test-Path -LiteralPath $cliCmd) {
    Write-Output "cmd.exe entry: $cliCmd"
  }
  Write-Output "Next: & `"$cliEntry`" --version"
  Write-Output "Run: & `"$cliEntry`" edge join <invite-link>"
  Write-Output "GUI: & `"$cliEntry`" gui"
  Write-Output "GUI headless check: cd `"$installRoot`"; npm run smoke:gui:headless"
  Write-Output '# To use `ha` in new PowerShell terminals, add these lines to your $PROFILE:'
  Write-Output "`$env:PATH = `"$binDir;`$env:PATH`""
  Write-Output "function ha { & `"$cliPs1`" @args }"
} finally {
  Pop-Location
}
