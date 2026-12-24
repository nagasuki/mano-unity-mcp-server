param(
    [string]$ReleaseDir = $PSScriptRoot,
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'ManoStudio\ManoUnityMCP'),
    [string]$VsCodeVsix = '',
    [switch]$Rollback,
    [switch]$Uninstall,
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseDir)
$root = [System.IO.Path]::GetFullPath($InstallRoot)
$rootOfInstall = [System.IO.Path]::GetPathRoot($root)
if ([string]::IsNullOrWhiteSpace($root) -or $root.TrimEnd('\') -eq $rootOfInstall.TrimEnd('\')) {
    throw "Refusing to use a filesystem root as InstallRoot: '$root'"
}
$binDir = Join-Path $root 'bin'
$versionsDir = Join-Path $root 'versions'
$payloadDir = Join-Path $root 'payloads'
$currentFile = Join-Path $root 'current.txt'
$previousFile = Join-Path $root 'previous.txt'
$markerFile = Join-Path $root 'install.json'
$wrapperFile = Join-Path $binDir 'manou.cmd'
$markerProduct = 'ManoUnityMCP-ServerInstaller'

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $temporary = "$Path.tmp-$([guid]::NewGuid().ToString('N'))"
    [System.IO.File]::WriteAllText($temporary, $Content, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
        Move-Item -LiteralPath $temporary -Destination $Path -Force
    } else {
        Move-Item -LiteralPath $temporary -Destination $Path
    }
}
function Read-TextIfExists {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        return (Get-Content -LiteralPath $Path -Raw).Trim()
    }
    return $null
}
function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Get-RequiredArtifact {
    param([object]$Manifest, [string]$Kind)
    $artifact = @($Manifest.artifacts) | Where-Object { $_.kind -eq $Kind } | Select-Object -First 1
    if ($null -eq $artifact) { return $null }
    return $artifact
}
function Assert-ZipSafe {
    param([string]$ZipPath)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($entry in $archive.Entries) {
            $name = [string]$entry.FullName
            if ([System.IO.Path]::IsPathRooted($name) -or $name -match '(^|[\\/])\.\.([\\/]|$)') {
                throw "Unsafe archive entry in $ZipPath`: $name"
            }
        }
    } finally {
        $archive.Dispose()
    }
}
function Get-ZipRootDirectory {
    param([string]$Directory)
    $childDirs = @(Get-ChildItem -LiteralPath $Directory -Directory -Force)
    $childFiles = @(Get-ChildItem -LiteralPath $Directory -File -Force)
    if ($childDirs.Count -eq 1 -and $childFiles.Count -eq 0) {
        return $childDirs[0].FullName
    }
    return $Directory
}
function Read-Marker {
    if (-not (Test-Path -LiteralPath $markerFile -PathType Leaf)) { return $null }
    return Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json
}
function Assert-Marker {
    $marker = Read-Marker
    if ($null -eq $marker -or $marker.product -ne $markerProduct) {
        throw "No Mano installer marker was found at '$markerFile'. Refusing to modify an unowned install directory."
    }
    return $marker
}
function Write-Marker {
    param([object]$Marker)
    Write-Utf8NoBom -Path $markerFile -Content ($Marker | ConvertTo-Json -Depth 10)
}
function Remove-OwnedPath {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $resolved = [System.IO.Path]::GetFullPath($Path)
    $rootWithSeparator = $root.TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($rootWithSeparator, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a path outside InstallRoot: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

if ($Uninstall -and $Rollback) {
    throw 'Use either -Uninstall or -Rollback, not both.'
}

if ($Uninstall) {
    $marker = Assert-Marker
    Remove-OwnedPath $binDir
    Remove-OwnedPath $versionsDir
    Remove-OwnedPath $payloadDir
    foreach ($file in @($currentFile, $previousFile, $markerFile)) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    $remaining = @(Get-ChildItem -LiteralPath $root -Force)
    if ($remaining.Count -eq 0) {
        Remove-Item -LiteralPath $root -Force
        Write-Host "Uninstalled Mano Unity MCP the CLI from $root (directory removed)."
    } else {
        Write-Host "Uninstalled Mano Unity MCP the CLI from $root; unrelated files were left in place:"
        $remaining | ForEach-Object { Write-Host "  $($_.Name)" }
    }
    exit 0
}

if ($Rollback) {
    $marker = Assert-Marker
    $current = Read-TextIfExists $currentFile
    $previous = Read-TextIfExists $previousFile
    if ([string]::IsNullOrWhiteSpace($previous)) {
        throw 'Rollback is not available: no previous version is recorded.'
    }
    foreach ($token in @($current, $previous)) {
        if ([string]::IsNullOrWhiteSpace($token) -or $token -notmatch '^[A-Za-z0-9._+-]+$' -or $token -in @('.', '..')) {
            throw "Invalid version pointer in install state: '$token'"
        }
    }
    $previousVersionDir = Join-Path $versionsDir $previous
    $currentVersionDir = Join-Path $versionsDir $current
    if (-not (Test-Path -LiteralPath $previousVersionDir -PathType Container)) {
        throw "Rollback target is missing: $previousVersionDir"
    }
    if (-not (Test-Path -LiteralPath $currentVersionDir -PathType Container)) {
        throw "Current version is missing: $currentVersionDir"
    }
    Write-Utf8NoBom -Path $currentFile -Content $previous
    Write-Utf8NoBom -Path $previousFile -Content $current
    if ($marker.PSObject.Properties.Name -contains 'current') { $marker.current = $previous }
    if ($marker.PSObject.Properties.Name -contains 'previous') { $marker.previous = $current }
    Write-Marker $marker
    Write-Host "Rolled back Mano Unity MCP CLI: current=$previous, previous=$current"
    Write-Host "Wrapper: $wrapperFile"
    exit 0
}

# ── Install / upgrade ──────────────────────────────────────────────────────
$manifestPath = Join-Path $releaseRoot 'RELEASE-MANIFEST.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Release manifest not found: $manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.product -ne 'Mano Unity MCP') { throw 'Release manifest product is not Mano Unity MCP.' }
$serverVersion = [string]$manifest.server.version
if ([string]::IsNullOrWhiteSpace($serverVersion) -or $serverVersion -notmatch '^[A-Za-z0-9._+-]+$' -or $serverVersion -in @('.', '..')) {
    throw "Invalid server version in manifest: '$serverVersion'"
}
if ($manifest.releaseEligible -ne $true) {
    Write-Warning 'This release manifest is marked releaseEligible:false; installing a development/pre-release package, not a stable release.'
}

$serverArtifact = Get-RequiredArtifact -Manifest $manifest -Kind 'server-cli-win64-zip'
if ($null -eq $serverArtifact) { throw 'Release manifest has no server-cli-win64-zip artifact.' }
$serverZip = Join-Path $releaseRoot ([string]$serverArtifact.name)
if (-not (Test-Path -LiteralPath $serverZip -PathType Leaf)) { throw "Server archive not found: $serverZip" }
if ((Get-Sha256 $serverZip) -ne ([string]$serverArtifact.sha256).ToLowerInvariant()) {
    throw "SHA-256 mismatch for server archive: $serverZip"
}
Assert-ZipSafe $serverZip

$pluginArtifact = Get-RequiredArtifact -Manifest $manifest -Kind 'upm-package-zip'
$pluginZip = $null
if ($null -ne $pluginArtifact) {
    $pluginZip = Join-Path $releaseRoot ([string]$pluginArtifact.name)
    if (-not (Test-Path -LiteralPath $pluginZip -PathType Leaf)) { throw "Plugin archive not found: $pluginZip" }
    if ((Get-Sha256 $pluginZip) -ne ([string]$pluginArtifact.sha256).ToLowerInvariant()) {
        throw "SHA-256 mismatch for plugin archive: $pluginZip"
    }
    Assert-ZipSafe $pluginZip
}
$vsixArtifact = Get-RequiredArtifact -Manifest $manifest -Kind 'vscode-extension-vsix'
if ([string]::IsNullOrWhiteSpace($VsCodeVsix) -and $null -ne $vsixArtifact) {
    $manifestVsix = Join-Path $releaseRoot ([string]$vsixArtifact.name)
    if (-not (Test-Path -LiteralPath $manifestVsix -PathType Leaf)) { throw "VS Code VSIX listed in manifest not found: $manifestVsix" }
    if ((Get-Sha256 $manifestVsix) -ne ([string]$vsixArtifact.sha256).ToLowerInvariant()) {
        throw "SHA-256 mismatch for VS Code VSIX: $manifestVsix"
    }
    $VsCodeVsix = $manifestVsix
} elseif (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) {
    $VsCodeVsix = [System.IO.Path]::GetFullPath($VsCodeVsix)
    if (-not (Test-Path -LiteralPath $VsCodeVsix -PathType Leaf)) { throw "VS Code VSIX not found: $VsCodeVsix" }
}

$oldMarker = Read-Marker
$oldCurrent = Read-TextIfExists $currentFile
if ([string]::IsNullOrWhiteSpace($oldCurrent)) { $oldCurrent = $null }
$ownedPaths = @($binDir, $versionsDir, $payloadDir, $currentFile, $previousFile)
$unmarkedOwnedState = @($ownedPaths | Where-Object { Test-Path -LiteralPath $_ })
if ($null -eq $oldMarker -and $unmarkedOwnedState.Count -gt 0) {
    throw "InstallRoot '$root' contains Mano layout files but no installer marker. Refusing to modify an unowned directory."
}
if ($null -ne $oldMarker -and $oldMarker.product -ne $markerProduct) {
    throw "Existing install marker at '$markerFile' has an unexpected product; refusing to modify."
}
if ($null -ne $oldMarker -and $null -ne $oldCurrent -and $oldCurrent -notmatch '^[A-Za-z0-9._+-]+$') {
    throw "Existing current pointer is invalid: '$oldCurrent'"
}
$versionDir = Join-Path $versionsDir $serverVersion
if ($oldCurrent -eq $serverVersion -and -not $Force) {
    throw "Version $serverVersion is already current. Use -Force to reinstall it."
}
if (Test-Path -LiteralPath $versionDir -PathType Container) {
    if (-not $Force) {
        throw "Version directory already exists: $versionDir (use -Force to replace it)."
    }
    if ($oldCurrent -ne $serverVersion) {
        throw "Refusing to replace an older version directory while another version is current. Remove it manually or roll forward."
    }
}
if ((Test-Path -LiteralPath $versionDir -PathType Container) -and $oldCurrent -eq $serverVersion) {
    Remove-Item -LiteralPath $versionDir -Recurse -Force
}

New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null
$stagingDir = Join-Path $versionsDir (".staging-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
try {
    [System.IO.Compression.ZipFile]::ExtractToDirectory($serverZip, $stagingDir)
    $serverRoot = Get-ZipRootDirectory $stagingDir
    $serverExe = Join-Path $serverRoot 'manou.exe'
    if (-not (Test-Path -LiteralPath $serverExe -PathType Leaf)) {
        throw "Server archive does not contain manou.exe at its root: $serverZip"
    }
    if ($serverRoot -eq $stagingDir) {
        # Zip had no wrapper directory; move entries into the final version directory directly.
        if (Test-Path -LiteralPath $versionDir) { Remove-Item -LiteralPath $versionDir -Recurse -Force }
        New-Item -ItemType Directory -Path $versionDir -Force | Out-Null
        Get-ChildItem -LiteralPath $stagingDir -Force | ForEach-Object {
            Move-Item -LiteralPath $_.FullName -Destination (Join-Path $versionDir $_.Name)
        }
    } else {
        Move-Item -LiteralPath $serverRoot -Destination $versionDir
    }
} finally {
    if (Test-Path -LiteralPath $stagingDir) { Remove-Item -LiteralPath $stagingDir -Recurse -Force }
}

$versionPayloadDir = Join-Path $payloadDir $serverVersion
New-Item -ItemType Directory -Path $versionPayloadDir -Force | Out-Null
Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $versionPayloadDir 'RELEASE-MANIFEST.json') -Force
if ($null -ne $pluginArtifact) {
    Copy-Item -LiteralPath $pluginZip -Destination (Join-Path $versionPayloadDir ([string]$pluginArtifact.name)) -Force
}
if (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) {
    Copy-Item -LiteralPath $VsCodeVsix -Destination (Join-Path $versionPayloadDir ([System.IO.Path]::GetFileName($VsCodeVsix))) -Force
}

$marker = if ($null -ne $oldMarker) { $oldMarker } else { [pscustomobject]@{ schemaVersion = 1; product = $markerProduct; versions = @(); current = $null; previous = $null } }
$versions = @($marker.versions)
$existing = $versions | Where-Object { $_.version -eq $serverVersion } | Select-Object -First 1
$record = [ordered]@{
    version = $serverVersion
    installedAtUtc = [DateTime]::UtcNow.ToString('o')
    serverZip = [string]$serverArtifact.name
    serverZipSha256 = [string]$serverArtifact.sha256
    serverVersion = $serverVersion
    pluginVersion = if ($null -ne $pluginArtifact) { [string]$manifest.plugin.version } else { $null }
    pluginZip = if ($null -ne $pluginArtifact) { [string]$pluginArtifact.name } else { $null }
    vsix = if (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) { [System.IO.Path]::GetFileName($VsCodeVsix) } else { $null }
    vsixSha256 = if (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) { Get-Sha256 $VsCodeVsix } else { $null }
    manifestSha256 = Get-Sha256 $manifestPath
    releaseEligible = [bool]$manifest.releaseEligible
}
if ($null -ne $existing) {
    $versions = @($versions | Where-Object { $_.version -ne $serverVersion })
}
$versions = @($versions) + @($record)
$marker.versions = @($versions)
if ($oldCurrent -and $oldCurrent -ne $serverVersion) { $marker.previous = $oldCurrent }
if ($oldCurrent -eq $null -or $oldCurrent -eq $serverVersion) {
    # previous stays as recorded
}
$marker.current = $serverVersion
Write-Marker $marker

New-Item -ItemType Directory -Path $binDir -Force | Out-Null
$wrapper = @'
@echo off
setlocal
for %%I in ("%~dp0..") do set "MANO_HOME=%%~fI"
set "MANO_VERSION="
for /f "usebackq delims=" %%V in ("%MANO_HOME%\current.txt") do set "MANO_VERSION=%%V"
if not defined MANO_VERSION exit /b 1
"%MANO_HOME%\versions\%MANO_VERSION%\manou.exe" %*
exit /b %ERRORLEVEL%
'@
Write-Utf8NoBom -Path $wrapperFile -Content (($wrapper -replace "`r?`n", "`r`n") + "`r`n")
if ($oldCurrent -and $oldCurrent -ne $serverVersion) {
    Write-Utf8NoBom -Path $previousFile -Content $oldCurrent
}
Write-Utf8NoBom -Path $currentFile -Content $serverVersion

$pluginVersionText = if ($null -ne $pluginArtifact) { [string]$manifest.plugin.version } else { 'not included' }
Write-Host "Installed Mano Unity MCP CLI $serverVersion to $root"
Write-Host "  Server:  $(Join-Path $versionDir 'manou.exe')"
if ($null -ne $pluginArtifact) { Write-Host "  Plugin payload: $(Join-Path $versionPayloadDir ([string]$pluginArtifact.name)) (UPM $pluginVersionText)" }
if (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) { Write-Host "  VSIX payload: $(Join-Path $versionPayloadDir ([System.IO.Path]::GetFileName($VsCodeVsix)))" }
Write-Host "  Wrapper: $wrapperFile"
if ($oldCurrent -and $oldCurrent -ne $serverVersion) { Write-Host "  Previous version retained for rollback: $oldCurrent" }
elseif (-not $oldCurrent) { Write-Host 'No previous version recorded yet.' }
Write-Host "Add '$binDir' to PATH if you want 'manou' available in new terminals."
Write-Host "Rollback:  pwsh -File `"$PSCommandPath`" -InstallRoot `"$root`" -Rollback"
Write-Host "Uninstall: pwsh -File `"$PSCommandPath`" -InstallRoot `"$root`" -Uninstall"
if ($manifest.releaseEligible -ne $true) {
    Write-Host 'Note: this is a pre-release/development package; the Phase 10 release gate has not been run.'
}
