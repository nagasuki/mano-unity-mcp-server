param(
    [string]$ReleaseDir = $PSScriptRoot,
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'ManoStudio\ManoUnityMCP'),
    [string]$VsCodeVsix = '',
    [switch]$InstallVsCodeExtension,
    [string]$CodeCli = 'code',
    [string]$VsCodeExtensionsDir = '',
    [string]$VsCodeUserDataDir = '',
    [switch]$InstallUnityPlugin,
    [string]$UnityProjectPath = '',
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
function Get-VsixIdentity {
    param([string]$ZipPath)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $entry = $archive.GetEntry('extension/package.json')
        if ($null -eq $entry) { throw "VSIX has no extension/package.json entry: $ZipPath" }
        $reader = New-Object System.IO.StreamReader($entry.Open())
        try { $package = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Close() }
        if (-not $package.publisher -or -not $package.name -or -not $package.version) {
            throw "VSIX extension/package.json is missing publisher/name/version: $ZipPath"
        }
        return [pscustomobject]@{
            id = "$($package.publisher).$($package.name)"
            name = [string]$package.name
            publisher = [string]$package.publisher
            version = [string]$package.version
        }
    } finally {
        $archive.Dispose()
    }
}
function Install-UnityPluginPackage {
    param([string]$ProjectDir, [string]$PluginName, [string]$PluginVersion, [string]$ZipPath)
    $packagesDir = Join-Path $ProjectDir 'Packages'
    $embeddedDir = Join-Path $packagesDir $PluginName
    $stagingDir = Join-Path $packagesDir ('.mano-stage-' + [guid]::NewGuid().ToString('N'))
    $backupDir = $null
    New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
    try {
        Assert-ZipSafe $ZipPath
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $stagingDir)
        $packageRoot = Get-ZipRootDirectory $stagingDir
        $packageJsonPath = Join-Path $packageRoot 'package.json'
        if (-not (Test-Path -LiteralPath $packageJsonPath -PathType Leaf)) {
            throw "Plugin archive does not contain package.json at its root: $ZipPath"
        }
        $package = Get-Content -LiteralPath $packageJsonPath -Raw | ConvertFrom-Json
        if ([string]$package.name -ne $PluginName -or [string]$package.version -ne $PluginVersion) {
            throw "Plugin archive identity $($package.name)@$($package.version) does not match expected $PluginName@$PluginVersion."
        }
        if (Test-Path -LiteralPath $embeddedDir) {
            $backupDir = Join-Path $packagesDir ('.mano-backup-' + [guid]::NewGuid().ToString('N'))
            Move-Item -LiteralPath $embeddedDir -Destination $backupDir
        }
        try {
            Move-Item -LiteralPath $packageRoot -Destination $embeddedDir
        } catch {
            if ($null -ne $backupDir -and (Test-Path -LiteralPath $backupDir) -and -not (Test-Path -LiteralPath $embeddedDir)) {
                Move-Item -LiteralPath $backupDir -Destination $embeddedDir
            }
            throw
        }
        if ($null -ne $backupDir -and (Test-Path -LiteralPath $backupDir)) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force
        }
    } finally {
        if (Test-Path -LiteralPath $stagingDir) { Remove-Item -LiteralPath $stagingDir -Recurse -Force }
    }
}
function Resolve-CodeCli {
    $command = Get-Command $CodeCli -ErrorAction SilentlyContinue
    if ($null -eq $command) { throw "VS Code CLI not found: $CodeCli" }
    return $command.Source
}
function Invoke-CodeCli {
    param([string]$Executable, [string[]]$Arguments)
    $output = & $Executable @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
    return [pscustomobject]@{ ExitCode = $exitCode; Text = $text }
}
function Get-CodeExtensionList {
    param([string]$Executable, [string]$ExtensionsDir = '', [string]$UserDataDir = '')
    $arguments = @()
    if (-not [string]::IsNullOrWhiteSpace($ExtensionsDir)) { $arguments += @('--extensions-dir', $ExtensionsDir) }
    if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $arguments += @('--user-data-dir', $UserDataDir) }
    $arguments += @('--list-extensions', '--show-versions')
    $result = Invoke-CodeCli -Executable $Executable -Arguments $arguments
    if ($result.ExitCode -ne 0) { throw "VS Code CLI --list-extensions failed: $($result.Text)" }
    return @($result.Text -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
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
    if ($marker.PSObject.Properties.Name -contains 'unityPlugin' -and $null -ne $marker.unityPlugin) {
        $unityState = $marker.unityPlugin
        $projectForUninstall = [string]$unityState.projectPath
        if (Test-Path -LiteralPath $projectForUninstall -PathType Container) {
            if (Test-Path -LiteralPath (Join-Path $projectForUninstall 'Temp\UnityLockfile')) {
                throw "Unity project appears open (Temp/UnityLockfile exists): $projectForUninstall. Close Unity and stop its worker before uninstalling."
            }
            $embeddedForUninstall = Join-Path $projectForUninstall (Join-Path 'Packages' ([string]$unityState.name))
            if (Test-Path -LiteralPath $embeddedForUninstall -PathType Container) {
                $embeddedPackageJson = Join-Path $embeddedForUninstall 'package.json'
                if (-not (Test-Path -LiteralPath $embeddedPackageJson -PathType Leaf)) {
                    throw "Embedded Unity plugin folder has no package.json: $embeddedForUninstall"
                }
                $embeddedPackage = Get-Content -LiteralPath $embeddedPackageJson -Raw | ConvertFrom-Json
                if ([string]$embeddedPackage.name -ne [string]$unityState.name -or [string]$embeddedPackage.version -ne [string]$unityState.version) {
                    throw "Embedded plugin identity $($embeddedPackage.name)@$($embeddedPackage.version) does not match installer record $($unityState.name)@$($unityState.version); remove it manually before uninstalling."
                }
                Remove-Item -LiteralPath $embeddedForUninstall -Recurse -Force
                Write-Host "Removed embedded Unity plugin $($unityState.name)@$($unityState.version) from $embeddedForUninstall"
            }
        } else {
            Write-Warning "Recorded Unity project no longer exists; skipped embedded plugin removal: $projectForUninstall"
        }
    }
    if ($marker.PSObject.Properties.Name -contains 'vscodeExtension' -and $null -ne $marker.vscodeExtension) {
        $vsCodeState = $marker.vscodeExtension
        $storedCodeCli = [string]$vsCodeState.codeCli
        if ([string]::IsNullOrWhiteSpace($storedCodeCli) -or -not (Get-Command $storedCodeCli -ErrorAction SilentlyContinue)) {
            throw "Cannot uninstall VS Code extension $($vsCodeState.id): recorded VS Code CLI '$storedCodeCli' is not available. Remove the extension manually and then retry or remove the install root."
        }
        $storedExtensionsDir = if ($vsCodeState.PSObject.Properties.Name -contains 'extensionsDir') { [string]$vsCodeState.extensionsDir } else { '' }
        $storedUserDataDir = if ($vsCodeState.PSObject.Properties.Name -contains 'userDataDir') { [string]$vsCodeState.userDataDir } else { '' }
        $listedBefore = Get-CodeExtensionList -Executable $storedCodeCli -ExtensionsDir $storedExtensionsDir -UserDataDir $storedUserDataDir
        $present = @($listedBefore | Where-Object { $_ -like "$($vsCodeState.id)@*" })
        if ($present.Count -gt 0) {
            $uninstallArgs = @()
            if (-not [string]::IsNullOrWhiteSpace($storedExtensionsDir)) { $uninstallArgs += @('--extensions-dir', $storedExtensionsDir) }
            if (-not [string]::IsNullOrWhiteSpace($storedUserDataDir)) { $uninstallArgs += @('--user-data-dir', $storedUserDataDir) }
            $uninstallResult = Invoke-CodeCli -Executable $storedCodeCli -Arguments ($uninstallArgs + @('--uninstall-extension', [string]$vsCodeState.id))
            if ($uninstallResult.ExitCode -ne 0) { throw "VS Code extension uninstall failed: $($uninstallResult.Text)" }
            $listedAfter = Get-CodeExtensionList -Executable $storedCodeCli -ExtensionsDir $storedExtensionsDir -UserDataDir $storedUserDataDir
            if (@($listedAfter | Where-Object { $_ -like "$($vsCodeState.id)@*" }).Count -gt 0) {
                throw "VS Code extension $($vsCodeState.id) is still listed after uninstall."
            }
            Write-Host "Uninstalled VS Code extension $($vsCodeState.id) from the recorded VS Code profile."
        }
    }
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
    if ($marker.PSObject.Properties.Name -contains 'unityPlugin' -and $null -ne $marker.unityPlugin) {
        $rollbackTargetRecord = @($marker.versions) | Where-Object { $_.version -eq $previous } | Select-Object -First 1
        if ($null -eq $rollbackTargetRecord -or [string]::IsNullOrWhiteSpace([string]$rollbackTargetRecord.pluginZip) -or [string]::IsNullOrWhiteSpace([string]$rollbackTargetRecord.pluginVersion)) {
            throw "Rollback target $previous has no recorded embedded Unity plugin payload; refusing to leave a mismatched server/plugin pair."
        }
        $rollbackProject = [string]$marker.unityPlugin.projectPath
        if (-not (Test-Path -LiteralPath $rollbackProject -PathType Container)) {
            throw "Rollback requires the recorded Unity project, but it was not found: $rollbackProject"
        }
        if (Test-Path -LiteralPath (Join-Path $rollbackProject 'Temp\UnityLockfile')) {
            throw "Unity project appears open (Temp/UnityLockfile exists): $rollbackProject. Close Unity and stop its worker before rollback."
        }
        $rollbackPluginZip = Join-Path (Join-Path $payloadDir $previous) ([string]$rollbackTargetRecord.pluginZip)
        if (-not (Test-Path -LiteralPath $rollbackPluginZip -PathType Leaf)) {
            throw "Rollback plugin payload not found: $rollbackPluginZip"
        }
        Install-UnityPluginPackage -ProjectDir $rollbackProject -PluginName ([string]$marker.unityPlugin.name) -PluginVersion ([string]$rollbackTargetRecord.pluginVersion) -ZipPath $rollbackPluginZip
        $marker.unityPlugin.version = [string]$rollbackTargetRecord.pluginVersion
        $marker.unityPlugin.pluginZip = [string]$rollbackTargetRecord.pluginZip
        $marker.unityPlugin.zipSha256 = Get-Sha256 $rollbackPluginZip
        Write-Host "Synchronized embedded Unity plugin to $($marker.unityPlugin.name)@$($marker.unityPlugin.version)"
    }
    Write-Utf8NoBom -Path $currentFile -Content $previous
    Write-Utf8NoBom -Path $previousFile -Content $current
    if ($marker.PSObject.Properties.Name -contains 'current') { $marker.current = $previous }
    if ($marker.PSObject.Properties.Name -contains 'previous') { $marker.previous = $current }
    Write-Marker $marker
    Write-Host "Rolled back Mano Unity MCP CLI: current=$previous, previous=$current"
    Write-Host "Wrapper: $wrapperFile"
    if ($marker.PSObject.Properties.Name -contains 'vscodeExtension' -and $null -ne $marker.vscodeExtension) {
        Write-Host "Note: the VS Code extension installed by this installer is not changed by server rollback."
    }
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
$pluginName = if ($null -ne $manifest.plugin) { [string]$manifest.plugin.name } else { '' }
$pluginVersion = if ($null -ne $manifest.plugin) { [string]$manifest.plugin.version } else { '' }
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
$vsixIdentity = $null
if (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) { $vsixIdentity = Get-VsixIdentity $VsCodeVsix }
$installVsCode = [bool]$InstallVsCodeExtension
$codeExecutable = $null
if ($installVsCode) {
    if ($null -eq $vsixIdentity) { throw '-InstallVsCodeExtension requires a VSIX payload (manifest-listed or -VsCodeVsix).' }
    if ($manifest.PSObject.Properties.Name -contains 'vscodeExtension' -and $null -ne $manifest.vscodeExtension) {
        if ($vsixIdentity.name -ne [string]$manifest.vscodeExtension.name -or $vsixIdentity.version -ne [string]$manifest.vscodeExtension.version) {
            throw "VSIX identity $($vsixIdentity.name)@$($vsixIdentity.version) does not match manifest vscodeExtension $($manifest.vscodeExtension.name)@$($manifest.vscodeExtension.version)."
        }
    }
    $codeExecutable = Resolve-CodeCli
    if (-not [string]::IsNullOrWhiteSpace($VsCodeExtensionsDir)) {
        $VsCodeExtensionsDir = [System.IO.Path]::GetFullPath($VsCodeExtensionsDir)
    }
    if (-not [string]::IsNullOrWhiteSpace($VsCodeUserDataDir)) {
        $VsCodeUserDataDir = [System.IO.Path]::GetFullPath($VsCodeUserDataDir)
    }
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
$installUnity = [bool]$InstallUnityPlugin
$existingUnity = $null
if ($null -ne $oldMarker -and $oldMarker.PSObject.Properties.Name -contains 'unityPlugin' -and $null -ne $oldMarker.unityPlugin) {
    $existingUnity = $oldMarker.unityPlugin
}
$unityProjectRoot = $null
$unityEmbeddedDir = $null
if ($installUnity) {
    if ([string]::IsNullOrWhiteSpace($UnityProjectPath)) { throw '-InstallUnityPlugin requires -UnityProjectPath.' }
    if ($null -eq $pluginArtifact) { throw '-InstallUnityPlugin requires a plugin archive in the release manifest.' }
    if ([string]::IsNullOrWhiteSpace($pluginName) -or [string]::IsNullOrWhiteSpace($pluginVersion)) {
        throw '-InstallUnityPlugin requires plugin name/version metadata in the release manifest.'
    }
    $unityProjectRoot = [System.IO.Path]::GetFullPath($UnityProjectPath)
    if (-not (Test-Path -LiteralPath $unityProjectRoot -PathType Container)) { throw "Unity project path not found: $unityProjectRoot" }
    $projectManifestPath = Join-Path $unityProjectRoot 'Packages\manifest.json'
    if (-not (Test-Path -LiteralPath $projectManifestPath -PathType Leaf)) { throw "Unity project manifest not found: $projectManifestPath" }
    if (-not (Test-Path -LiteralPath (Join-Path $unityProjectRoot 'ProjectSettings\ProjectVersion.txt') -PathType Leaf)) {
        throw "Unity project version file not found under: $unityProjectRoot"
    }
    if (Test-Path -LiteralPath (Join-Path $unityProjectRoot 'Temp\UnityLockfile')) {
        throw "Unity project appears open (Temp/UnityLockfile exists): $unityProjectRoot. Close Unity and stop its worker before installing the plugin."
    }
    $projectManifest = Get-Content -LiteralPath $projectManifestPath -Raw | ConvertFrom-Json
    $projectDependencies = $projectManifest.dependencies
    if ($null -ne $projectDependencies) {
        $dependencyNames = @($projectDependencies.PSObject.Properties.Name)
        if ($dependencyNames -contains $pluginName) {
            throw "Unity project manifest already depends on $pluginName. Remove that dependency before using the embedded-package installer."
        }
        if ($dependencyNames -contains 'com.anklebreaker.unity-mcp') {
            throw "Unity project manifest still references legacy com.anklebreaker.unity-mcp. Migrate/remove it before installing; do not leave duplicate bridge packages."
        }
    }
    $legacyEmbeddedDir = Join-Path (Join-Path $unityProjectRoot 'Packages') 'com.anklebreaker.unity-mcp'
    if (Test-Path -LiteralPath $legacyEmbeddedDir) {
        throw "Unity project already contains embedded legacy package com.anklebreaker.unity-mcp. Remove it before installing."
    }
    $unityEmbeddedDir = Join-Path (Join-Path $unityProjectRoot 'Packages') $pluginName
    if ($null -ne $existingUnity) {
        $recordedProject = [System.IO.Path]::GetFullPath([string]$existingUnity.projectPath)
        if (-not [string]::Equals($recordedProject, $unityProjectRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "InstallRoot already manages the embedded Unity plugin for '$recordedProject'. Use that project or uninstall the existing integration first."
        }
    } elseif (Test-Path -LiteralPath $unityEmbeddedDir) {
        throw "Unity project already contains an embedded package at $unityEmbeddedDir that was not installed by this installer. Resolve it manually before installing."
    }
} elseif ($null -ne $existingUnity) {
    throw "InstallRoot manages an embedded Unity plugin. Pass -InstallUnityPlugin -UnityProjectPath <same project> to keep server/plugin versions paired, or uninstall first."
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

$installedVsCode = $false
if ($installVsCode) {
    try {
        if (-not [string]::IsNullOrWhiteSpace($VsCodeExtensionsDir)) {
            New-Item -ItemType Directory -Path $VsCodeExtensionsDir -Force | Out-Null
        }
        if (-not [string]::IsNullOrWhiteSpace($VsCodeUserDataDir)) {
            New-Item -ItemType Directory -Path $VsCodeUserDataDir -Force | Out-Null
        }
        $commonArgs = @()
        if (-not [string]::IsNullOrWhiteSpace($VsCodeExtensionsDir)) { $commonArgs += @('--extensions-dir', $VsCodeExtensionsDir) }
        if (-not [string]::IsNullOrWhiteSpace($VsCodeUserDataDir)) { $commonArgs += @('--user-data-dir', $VsCodeUserDataDir) }
        $installResult = Invoke-CodeCli -Executable $codeExecutable -Arguments ($commonArgs + @('--install-extension', $VsCodeVsix, '--force'))
        if ($installResult.ExitCode -ne 0) { throw "VS Code extension install failed: $($installResult.Text)" }
        $expectedExtension = "$($vsixIdentity.id)@$($vsixIdentity.version)"
        $listedExtensions = Get-CodeExtensionList -Executable $codeExecutable -ExtensionsDir $VsCodeExtensionsDir -UserDataDir $VsCodeUserDataDir
        if ($listedExtensions -notcontains $expectedExtension) {
            throw "VS Code extension $expectedExtension was not found after install: $($listedExtensions -join ', ')"
        }
        $installedVsCode = $true
    } catch {
        # The server version/payload were staged but no pointer or marker was
        # updated yet. Remove them so a failed extension install leaves no
        # apparently-installed version behind.
        if (Test-Path -LiteralPath $versionDir) { Remove-Item -LiteralPath $versionDir -Recurse -Force }
        if (Test-Path -LiteralPath $versionPayloadDir) { Remove-Item -LiteralPath $versionPayloadDir -Recurse -Force }
        throw
    }
}

$installedUnity = $false
if ($installUnity) {
    try {
        Install-UnityPluginPackage -ProjectDir $unityProjectRoot -PluginName $pluginName -PluginVersion $pluginVersion -ZipPath $pluginZip
        $installedUnity = $true
    } catch {
        if ($installedVsCode) {
            try {
                $rollbackArgs = @()
                if (-not [string]::IsNullOrWhiteSpace($VsCodeExtensionsDir)) { $rollbackArgs += @('--extensions-dir', $VsCodeExtensionsDir) }
                if (-not [string]::IsNullOrWhiteSpace($VsCodeUserDataDir)) { $rollbackArgs += @('--user-data-dir', $VsCodeUserDataDir) }
                Invoke-CodeCli -Executable $codeExecutable -Arguments ($rollbackArgs + @('--uninstall-extension', [string]$vsixIdentity.id)) | Out-Null
            } catch { }
        }
        if (Test-Path -LiteralPath $versionDir) { Remove-Item -LiteralPath $versionDir -Recurse -Force }
        if (Test-Path -LiteralPath $versionPayloadDir) { Remove-Item -LiteralPath $versionPayloadDir -Recurse -Force }
        throw
    }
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
if ($installedVsCode) {
    $marker | Add-Member -NotePropertyName 'vscodeExtension' -NotePropertyValue ([pscustomobject]@{
        id = $vsixIdentity.id
        name = $vsixIdentity.name
        publisher = $vsixIdentity.publisher
        version = $vsixIdentity.version
        vsix = [System.IO.Path]::GetFileName($VsCodeVsix)
        vsixSha256 = Get-Sha256 $VsCodeVsix
        codeCli = $codeExecutable
        extensionsDir = if (-not [string]::IsNullOrWhiteSpace($VsCodeExtensionsDir)) { $VsCodeExtensionsDir } else { $null }
        userDataDir = if (-not [string]::IsNullOrWhiteSpace($VsCodeUserDataDir)) { $VsCodeUserDataDir } else { $null }
        installedAtUtc = [DateTime]::UtcNow.ToString('o')
    }) -Force
}
if ($installedUnity) {
    $marker | Add-Member -NotePropertyName 'unityPlugin' -NotePropertyValue ([pscustomobject]@{
        name = $pluginName
        version = $pluginVersion
        projectPath = $unityProjectRoot
        embeddedPath = $unityEmbeddedDir
        pluginZip = [string]$pluginArtifact.name
        zipSha256 = [string]$pluginArtifact.sha256
        installedAtUtc = [DateTime]::UtcNow.ToString('o')
    }) -Force
}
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
if ($installedVsCode) { Write-Host "  VS Code extension: $($vsixIdentity.id)@$($vsixIdentity.version) installed" }
if ($installedUnity) { Write-Host "  Unity plugin: $pluginName@$pluginVersion embedded at $unityEmbeddedDir" }
Write-Host "  Wrapper: $wrapperFile"
if ($oldCurrent -and $oldCurrent -ne $serverVersion) { Write-Host "  Previous version retained for rollback: $oldCurrent" }
elseif (-not $oldCurrent) { Write-Host 'No previous version recorded yet.' }
Write-Host "Add '$binDir' to PATH if you want 'manou' available in new terminals."
Write-Host "Rollback:  pwsh -File `"$PSCommandPath`" -InstallRoot `"$root`" -Rollback"
Write-Host "Uninstall: pwsh -File `"$PSCommandPath`" -InstallRoot `"$root`" -Uninstall"
if ($manifest.releaseEligible -ne $true) {
    Write-Host 'Note: this is a pre-release/development package; the Phase 10 release gate has not been run.'
}
