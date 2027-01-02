param(
  [string]$Root = (Join-Path $PSScriptRoot '..')
)

$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  Write-Host 'Not Windows; skipping installer integrity fix.'
  exit 0
}

# PowerShell 7 changes PSModulePath for its own modules. A Windows PowerShell
# 5.1 child (for example `powershell` launched from a `shell: pwsh` CI step)
# inherits it and can fail to autoload its inbox modules, so restore the
# default Windows PowerShell module search path before using any cmdlets.
if ($PSVersionTable.PSVersion.Major -lt 6) {
  $programFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { $env:SystemRoot }
  $userProfile = if ($env:USERPROFILE) { $env:USERPROFILE } else { $env:HOME }
  $inboxModules = [System.IO.Path]::Combine($env:SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
  $programModules = [System.IO.Path]::Combine($programFiles, 'WindowsPowerShell', 'Modules')
  $userModules = [System.IO.Path]::Combine($userProfile, 'Documents', 'WindowsPowerShell', 'Modules')
  $env:PSModulePath = @($userModules, $programModules, $inboxModules) -join ';'
}

$icacls = [System.IO.Path]::Combine($env:SystemRoot, 'System32', 'icacls.exe')
if (-not [System.IO.File]::Exists($icacls)) {
  throw "icacls.exe not found at $icacls"
}

$rootPath = (Resolve-Path -LiteralPath $Root).Path
$targets = @()

$releaseExe = Join-Path $rootPath 'src-tauri\target\release\tauriview.exe'
if (Test-Path -LiteralPath $releaseExe) {
  $targets += $releaseExe
}

$nsisDir = Join-Path $rootPath 'src-tauri\target\release\bundle\nsis'
if (Test-Path -LiteralPath $nsisDir) {
  $targets += Get-ChildItem -LiteralPath $nsisDir -Filter '*.exe' -File |
    ForEach-Object { $_.FullName }
}

$targets = $targets | Select-Object -Unique
if (-not $targets) {
  Write-Warning "No built Windows executable found under $rootPath. Run 'tauri build' first."
  exit 0
}

# icacls /save writes the security descriptor as language-independent SDDL
# (UTF-16LE), including the SACL mandatory integrity label, without requiring
# elevation. Get-Acl omits the label by default and also drags in a module that
# Windows PowerShell 5.1 may fail to autoload under a PowerShell 7 parent.
function Get-MandatoryIntegritySddl([string]$Path) {
  $scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("tauriview-acl-" + [guid]::NewGuid().ToString('N'))
  [System.IO.Directory]::CreateDirectory($scratch) | Out-Null
  $aclFile = Join-Path $scratch 'acl.txt'
  try {
    & $icacls $Path /save $aclFile | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "icacls /save failed for $Path (exit $LASTEXITCODE)"
    }
    if (-not (Test-Path -LiteralPath $aclFile)) {
      throw "icacls /save produced no descriptor for $Path"
    }
    return [System.IO.File]::ReadAllText($aclFile, [System.Text.Encoding]::Unicode)
  } finally {
    if (Test-Path -LiteralPath $aclFile) {
      Remove-Item -LiteralPath $aclFile -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $scratch) {
      Remove-Item -LiteralPath $scratch -Force -ErrorAction SilentlyContinue
    }
  }
}

function Test-LowIntegritySddl([string]$Sddl) {
  $sacl = if ($Sddl -match 'S:([^\r\n]*)') { $Matches[1] } else { '' }
  $pattern = '\(ML;[^)]*;([^;)]+)\)'
  foreach ($match in [regex]::Matches($sacl, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
    $sid = $match.Groups[1].Value.Trim().ToUpperInvariant()
    if ($sid -eq 'LW') { return $true }
    if ($sid -match '^S-1-16-(\d+)$') {
      if ([int]$Matches[1] -lt 8192) { return $true }
    }
  }
  return $false
}

foreach ($path in $targets) {
  & $icacls $path /setintegritylevel M | Out-Null
  if ($LASTEXITCODE -eq 5) {
    throw "Access denied setting integrity on $path. Run this from a normal (non-sandboxed) terminal."
  }
  if ($LASTEXITCODE -ne 0) {
    throw "icacls failed for $path (exit $LASTEXITCODE)"
  }

  # Low integrity is the failure mode we care about. Medium may be implicit,
  # so the SDDL does not necessarily contain an explicit ME label.
  $sddl = Get-MandatoryIntegritySddl $path
  if (Test-LowIntegritySddl $sddl) {
    throw "Integrity is still Low: $path"
  }
  Write-Host "Integrity set to Medium: $path"
}
