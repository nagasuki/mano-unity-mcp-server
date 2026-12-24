param(
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\dist'),
    [string]$PluginPath = (Join-Path (Split-Path $PSScriptRoot -Parent) '..\mano-unity-mcp-plugin'),
    [switch]$SkipBuild,
    [switch]$KeepStaging,
    [switch]$IncludeVsCodeExtension,
    [string]$VsCodeVsixPath = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$serverRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$pluginRoot = [System.IO.Path]::GetFullPath($PluginPath)
$outputRoot = [System.IO.Path]::GetFullPath($OutputDir)

if (-not (Test-Path -LiteralPath $pluginRoot -PathType Container)) {
    throw "Plugin repository not found at '$pluginRoot'. Pass -PluginPath explicitly."
}

$serverVersionMatch = [regex]::Match((Get-Content -LiteralPath (Join-Path $serverRoot 'Cargo.toml') -Raw), '(?ms)^version\s*=\s*"([^"]+)"')
if (-not $serverVersionMatch.Success) { throw 'Could not read the server workspace version from Cargo.toml.' }
$serverVersion = $serverVersionMatch.Groups[1].Value
$pluginPackage = Get-Content -LiteralPath (Join-Path $pluginRoot 'package.json') -Raw | ConvertFrom-Json
$pluginName = [string]$pluginPackage.name
$pluginVersion = [string]$pluginPackage.version
if (-not $pluginName -or -not $pluginVersion) { throw 'Could not read name/version from the plugin package.json.' }

$extensionRoot = Join-Path $serverRoot 'editors\vscode'
$extensionPackage = $null
$wantVsix = $IncludeVsCodeExtension -or (-not [string]::IsNullOrWhiteSpace($VsCodeVsixPath))
if ($wantVsix) {
    $extensionPackagePath = Join-Path $extensionRoot 'package.json'
    if (-not (Test-Path -LiteralPath $extensionPackagePath -PathType Leaf)) {
        throw "VS Code extension package.json not found at '$extensionPackagePath'."
    }
    $extensionPackage = Get-Content -LiteralPath $extensionPackagePath -Raw | ConvertFrom-Json
}
if (-not $SkipBuild) {
    . (Join-Path $PSScriptRoot 'rust-env.ps1')
    Push-Location $serverRoot
    try {
        & cargo build --release -p mano-cli
        if ($LASTEXITCODE -ne 0) { throw "cargo build --release -p mano-cli failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

$exe = Join-Path $serverRoot 'target\release\manou.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "Release binary not found at '$exe'. Run scripts/check.ps1 or omit -SkipBuild."
}

function Get-GitCommit {
    param([string]$RepoPath)
    $value = & git -C $RepoPath rev-parse HEAD 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $value) { return 'unknown' }
    return ([string]$value).Trim()
}
function Test-GitDirty {
    param([string]$RepoPath)
    $value = & git -C $RepoPath status --porcelain 2>$null
    if ($LASTEXITCODE -ne 0) { return $true }
    return (($value -join "`n").Trim().Length -gt 0)
}

$serverCommit = Get-GitCommit $serverRoot
$pluginCommit = Get-GitCommit $pluginRoot
$serverDirty = Test-GitDirty $serverRoot
$pluginDirty = Test-GitDirty $pluginRoot

$stagingRoot = Join-Path $serverRoot '.work\package-release\staging'
if (Test-Path -LiteralPath $stagingRoot) {
    Remove-Item -LiteralPath $stagingRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null

$serverStageName = "mano-unity-mcp-server-$serverVersion-win64"
$pluginStageName = "$pluginName-$pluginVersion"
$serverStage = Join-Path $stagingRoot $serverStageName
$pluginStage = Join-Path $stagingRoot $pluginStageName
New-Item -ItemType Directory -Path $serverStage -Force | Out-Null
New-Item -ItemType Directory -Path $pluginStage -Force | Out-Null

# Server/CLI package: native executable, notices, license, usage docs and
# generated evidence. No Node.js runtime is required by the packaged binary.
Copy-Item -LiteralPath $exe -Destination (Join-Path $serverStage 'manou.exe')
foreach ($file in 'LICENSE', 'NOTICE', 'README.md', 'icon.png') {
    $source = Join-Path $serverRoot $file
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $serverStage $file) }
}
foreach ($folder in 'LICENSES', 'docs', 'manifests') {
    $source = Join-Path $serverRoot $folder
    if (Test-Path -LiteralPath $source) {
        Copy-Item -LiteralPath $source -Destination $serverStage -Recurse -Force
    }
}

# UPM package: preserve all imported folder/file .meta files; exclude VCS and
# build/cache artifacts.
$excluded = @('.git', '.github', '.gitignore', '.gitattributes', '.work', 'Library', 'Temp', 'Logs', 'obj', '.vs', 'node_modules', 'dist')
Get-ChildItem -LiteralPath $pluginRoot -Force | Where-Object { $excluded -notcontains $_.Name } | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $pluginStage -Recurse -Force
}
foreach ($required in 'package.json', 'Editor\MCPBridgeServer.cs', 'Runtime\ManoPlayerCapture.cs', 'LICENSE', 'NOTICE', 'docs\DECISIONS.md') {
    if (-not (Test-Path -LiteralPath (Join-Path $pluginStage $required))) {
        throw "Plugin package staging is missing required file '$required'."
    }
}

if (-not (Test-Path -LiteralPath $outputRoot)) {
    New-Item -ItemType Directory -Path $outputRoot -Force | Out-Null
}
$vsixName = $null
$vsixPath = $null
if ($wantVsix) {
    if (-not [string]::IsNullOrWhiteSpace($VsCodeVsixPath)) {
        $sourceVsix = [System.IO.Path]::GetFullPath($VsCodeVsixPath)
        if (-not (Test-Path -LiteralPath $sourceVsix -PathType Leaf)) { throw "VSIX not found: $sourceVsix" }
        $vsixName = [System.IO.Path]::GetFileName($sourceVsix)
        $vsixPath = Join-Path $outputRoot $vsixName
        if (-not $sourceVsix.Equals($vsixPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            Copy-Item -LiteralPath $sourceVsix -Destination $vsixPath -Force
        }
    } else {
        $vsixName = "$($extensionPackage.name)-$($extensionPackage.version).vsix"
        & (Join-Path $PSScriptRoot 'package-vscode-extension.ps1') -OutputDir $outputRoot | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "package-vscode-extension.ps1 failed with exit code $LASTEXITCODE" }
        $vsixPath = Join-Path $outputRoot $vsixName
        if (-not (Test-Path -LiteralPath $vsixPath -PathType Leaf)) { throw "VS Code extension packaging did not produce $vsixName" }
    }
}
$serverZipName = "mano-unity-mcp-server-$serverVersion-win64.zip"
$pluginZipName = "$pluginName-$pluginVersion.zip"
$serverZip = Join-Path $outputRoot $serverZipName
$pluginZip = Join-Path $outputRoot $pluginZipName
foreach ($zipPath in @($serverZip, $pluginZip)) {
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
}
[System.IO.Compression.ZipFile]::CreateFromDirectory($serverStage, $serverZip, [System.IO.Compression.CompressionLevel]::Optimal, $true)
[System.IO.Compression.ZipFile]::CreateFromDirectory($pluginStage, $pluginZip, [System.IO.Compression.CompressionLevel]::Optimal, $true)

$installerName = 'install-manou.ps1'
$installerSource = Join-Path $serverRoot 'scripts\install-manou.ps1'
if (-not (Test-Path -LiteralPath $installerSource -PathType Leaf)) {
    throw "Installer script not found at '$installerSource'."
}
$installerPath = Join-Path $outputRoot $installerName
Copy-Item -LiteralPath $installerSource -Destination $installerPath -Force

function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$artifacts = @(
    [ordered]@{
        name = $serverZipName
        kind = 'server-cli-win64-zip'
        bytes = (Get-Item -LiteralPath $serverZip).Length
        sha256 = Get-Sha256 $serverZip
    },
    [ordered]@{
        name = $pluginZipName
        kind = 'upm-package-zip'
        bytes = (Get-Item -LiteralPath $pluginZip).Length
        sha256 = Get-Sha256 $pluginZip
    },
    [ordered]@{
        name = $installerName
        kind = 'installer-powershell'
        bytes = (Get-Item -LiteralPath $installerPath).Length
        sha256 = Get-Sha256 $installerPath
    }
)
if ($null -ne $vsixPath) {
    $artifacts += [ordered]@{
        name = $vsixName
        kind = 'vscode-extension-vsix'
        bytes = (Get-Item -LiteralPath $vsixPath).Length
        sha256 = Get-Sha256 $vsixPath
    }
}

$manifest = [ordered]@{
    schemaVersion = 1
    product = 'Mano Unity MCP'
    releaseStage = 'development-package'
    releaseEligible = $false
    notes = 'Pre-release packaging validation; the Phase 10 full release gate has not been run.'
    server = [ordered]@{
        version = $serverVersion
        commit = $serverCommit
        worktreeDirty = $serverDirty
        binary = 'manou.exe'
        upstreamBaseline = 'v2.36.0 @ a669788cd367de7f0b7bfd657a66807a9156628a'
    }
    plugin = [ordered]@{
        name = $pluginName
        version = $pluginVersion
        commit = $pluginCommit
        worktreeDirty = $pluginDirty
        upstreamBaseline = 'v2.41.5 @ 44f072f8f27042ce4f1d6642d8db7e5b11762247'
    }
    artifacts = $artifacts
    checksumsFile = 'SHA256SUMS'
    packagingTool = 'scripts/package-release.ps1'
    generatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
}
if ($null -ne $vsixPath) {
    $manifest['vscodeExtension'] = [ordered]@{
        name = [string]$extensionPackage.name
        version = [string]$extensionPackage.version
        artifact = $vsixName
        commit = $serverCommit
        worktreeDirty = $serverDirty
    }
}
$manifestPath = Join-Path $outputRoot 'RELEASE-MANIFEST.json'
$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
$manifestHash = Get-Sha256 $manifestPath
$sumLines = @()
foreach ($artifact in $artifacts) {
    $sumLines += ("{0}  {1}" -f (Get-Sha256 (Join-Path $outputRoot $artifact.name)), $artifact.name)
}
$sumLines += ("{0}  {1}" -f $manifestHash, 'RELEASE-MANIFEST.json')
$sums = $sumLines | Sort-Object
Set-Content -LiteralPath (Join-Path $outputRoot 'SHA256SUMS') -Value $sums -Encoding ASCII

if (-not $KeepStaging) {
    Remove-Item -LiteralPath $stagingRoot -Recurse -Force
}

Write-Host "Packaged server $serverVersion ($serverCommit) and $pluginName $pluginVersion ($pluginCommit)."
Write-Host "Server archive: $serverZip"
Write-Host "Plugin archive: $pluginZip"
Write-Host "Installer:      $installerPath"
if ($null -ne $vsixPath) { Write-Host "VSIX:           $vsixPath" }
Write-Host "Manifest:       $manifestPath"
Write-Host "SHA256SUMS:     $(Join-Path $outputRoot 'SHA256SUMS')"
Write-Host 'Release stage:   development-package (Phase 10 release gate not passed).'
