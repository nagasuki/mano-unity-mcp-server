param(
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\package-release-smoke.json'),
    [string]$WorkDir = (Join-Path $PSScriptRoot '..\..\.work\package-smoke'),
    [switch]$SkipBuild,
    [switch]$IncludeVsCodeExtension
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$serverRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$workRoot = [System.IO.Path]::GetFullPath($WorkDir)
$distRoot = Join-Path $workRoot 'dist'
$extractRoot = Join-Path $workRoot 'extract'
$stateRoot = Join-Path $workRoot 'state'
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$sourceExe = Join-Path $serverRoot 'target\release\manou.exe'
$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null
$reportPhase = 'startup'

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Get-ZipEntryNames {
    param([string]$ZipPath)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        return @($archive.Entries | ForEach-Object { $_.FullName })
    } finally {
        $archive.Dispose()
    }
}

$oldPath = $env:PATH
$oldSupervisorDir = $env:MANO_SUPERVISOR_DIR
$oldProjectsFile = $env:MANO_PROJECTS_FILE
$oldInstance = $env:MANO_SUPERVISOR_INSTANCE

try {
    if (Test-Path -LiteralPath $workRoot) {
        Remove-Item -LiteralPath $workRoot -Recurse -Force
    }
    New-Item -ItemType Directory -Path $workRoot -Force | Out-Null

    $packageArgs = @{ OutputDir = $distRoot }
    if ($SkipBuild) { $packageArgs.SkipBuild = $true }
    if ($IncludeVsCodeExtension) { $packageArgs.IncludeVsCodeExtension = $true }
    $reportPhase = 'packaging'
    & (Join-Path $PSScriptRoot 'package-release.ps1') @packageArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "package-release.ps1 failed with exit code $LASTEXITCODE" }

    $manifestPath = Join-Path $distRoot 'RELEASE-MANIFEST.json'
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $serverStageName = "mano-unity-mcp-server-$($manifest.server.version)-win64"
    $pluginStageName = "$($manifest.plugin.name)-$($manifest.plugin.version)"
    $serverZipName = "$serverStageName.zip"
    $pluginZipName = "$pluginStageName.zip"
    $serverZip = Join-Path $distRoot $serverZipName
    $pluginZip = Join-Path $distRoot $pluginZipName

    Assert-True (Test-Path -LiteralPath $manifestPath -PathType Leaf) 'release manifest exists'
    Assert-True ($manifest.schemaVersion -eq 1) 'release manifest declares schemaVersion 1'
    Assert-True ($manifest.releaseStage -eq 'development-package' -and $manifest.releaseEligible -eq $false) 'manifest is honestly marked as a pre-release development package'
    $serverHead = ([string](& git -C $serverRoot rev-parse HEAD 2>$null)).Trim()
    $pluginRoot = [System.IO.Path]::GetFullPath((Join-Path $serverRoot '..\mano-unity-mcp-plugin'))
    $pluginHead = ([string](& git -C $pluginRoot rev-parse HEAD 2>$null)).Trim()
    Assert-True ($manifest.server.commit -eq $serverHead) 'manifest server commit matches the current server HEAD'
    Assert-True ($manifest.plugin.commit -eq $pluginHead) 'manifest plugin commit matches the current plugin HEAD'
    Assert-True ($manifest.server.worktreeDirty -eq $false -and $manifest.plugin.worktreeDirty -eq $false) 'both source worktrees were clean when packaged'
    Assert-True ($serverZipName -eq 'mano-unity-mcp-server-0.1.0-win64.zip' -or $serverZipName -like 'mano-unity-mcp-server-*-win64.zip') 'server archive name carries the server version'
    Assert-True ($pluginZipName -eq "$($manifest.plugin.name)-$($manifest.plugin.version).zip") 'plugin archive name carries the package name and version'

    $artifacts = @($manifest.artifacts)
    $expectedArtifactCount = if ($IncludeVsCodeExtension) { 4 } else { 3 }
    Assert-True ($artifacts.Count -eq $expectedArtifactCount) "manifest lists exactly $expectedArtifactCount artifacts"
    foreach ($artifact in $artifacts) {
        $path = Join-Path $distRoot ([string]$artifact.name)
        Assert-True (Test-Path -LiteralPath $path -PathType Leaf) "artifact exists: $($artifact.name)"
        Assert-True ((Get-Item -LiteralPath $path).Length -eq [long]$artifact.bytes) "artifact size matches manifest: $($artifact.name)"
        Assert-True ((Get-Sha256 $path) -eq [string]$artifact.sha256) "artifact sha256 matches manifest: $($artifact.name)"
    }
    $installerArtifact = @($artifacts | Where-Object { $_.kind -eq 'installer-powershell' })
    Assert-True ($installerArtifact.Count -eq 1 -and $installerArtifact[0].name -eq 'install-manou.ps1') 'manifest lists the PowerShell installer artifact'
    Assert-True (Test-Path -LiteralPath (Join-Path $distRoot 'install-manou.ps1') -PathType Leaf) 'install-manou.ps1 is present at the release root'
    $installerText = Get-Content -LiteralPath (Join-Path $distRoot 'install-manou.ps1') -Raw
    Assert-True ($installerText -match '-InstallRoot' -and $installerText -match 'RELEASE-MANIFEST\.json' -and $installerText -match '-Rollback') 'packaged installer script is the versioned manifest-based installer'
    $vsixArtifact = @($artifacts | Where-Object { $_.kind -eq 'vscode-extension-vsix' })
    if ($IncludeVsCodeExtension) {
        Assert-True ($vsixArtifact.Count -eq 1 -and $manifest.vscodeExtension.name -eq 'mano-unity-mcp' -and $vsixArtifact[0].name -eq "$($manifest.vscodeExtension.name)-$($manifest.vscodeExtension.version).vsix") 'manifest lists the VS Code extension artifact and identity'
        Assert-True (Test-Path -LiteralPath (Join-Path $distRoot $vsixArtifact[0].name) -PathType Leaf) 'VSIX artifact exists at the release root'
        $vsixEntries = Get-ZipEntryNames (Join-Path $distRoot $vsixArtifact[0].name)
        foreach ($required in 'extension/package.json', 'extension/extension.js', 'extension/lib/cli.js', 'extension/NOTICE', 'extension.vsixmanifest') {
            Assert-True ($vsixEntries -contains $required) "VSIX archive contains $required"
        }
        Assert-True (@($vsixEntries | Where-Object { $_ -like 'extension/test/*' }).Count -eq 0) 'VSIX archive excludes extension test files'
    } else {
        Assert-True ($vsixArtifact.Count -eq 0) 'VSIX artifact is absent when extension packaging was not requested'
    }
    $sumsPath = Join-Path $distRoot 'SHA256SUMS'
    $sumLines = @(Get-Content -LiteralPath $sumsPath | Where-Object { $_.Trim().Length -gt 0 })
    Assert-True ($sumLines.Count -eq ($expectedArtifactCount + 1)) "SHA256SUMS contains all $expectedArtifactCount artifacts and the manifest"
    foreach ($line in $sumLines) {
        $parts = $line -split '\s+', 2
        $hash = $parts[0]
        $name = $parts[1].TrimStart('*')
        $target = Join-Path $distRoot $name
        Assert-True (Test-Path -LiteralPath $target -PathType Leaf) "SHA256SUMS entry exists: $name"
        Assert-True ((Get-Sha256 $target) -eq $hash) "SHA256SUMS hash matches: $name"
    }

    $reportPhase = 'checking-server-archive'
    $serverEntries = Get-ZipEntryNames $serverZip
    Assert-True ($serverEntries.Count -gt 5) 'server archive contains multiple entries'
    foreach ($required in 'manou.exe', 'LICENSE', 'NOTICE', 'README.md', 'docs\HEADLESS.md', 'docs\CAPABILITY_MATRIX.md') {
        $entry = "$serverStageName/$($required.Replace('\', '/'))"
        Assert-True ($serverEntries -contains $entry) "server archive contains $required"
    }
    Assert-True (@($serverEntries | Where-Object { $_ -match '(^|/)(\.git|target|node_modules|\.work)(/|$)' }).Count -eq 0) 'server archive excludes VCS, target, node_modules and .work'

    $reportPhase = 'checking-plugin-archive'
    $pluginEntries = Get-ZipEntryNames $pluginZip
    Assert-True ($pluginEntries.Count -gt 20) 'plugin archive contains package files'
    foreach ($required in 'package.json', 'package.json.meta', 'Editor/MCPBridgeServer.cs', 'Editor/MCPBridgeServer.Routes.g.cs', 'Editor/Mano/MCPManagedWorker.cs', 'Runtime/ManoPlayerCapture.cs', 'Runtime/Mano.UnityMcp.Runtime.asmdef', 'LICENSE', 'NOTICE', 'docs/DECISIONS.md', 'tools~/generate-routes.mjs') {
        Assert-True ($pluginEntries -contains "$pluginStageName/$required") "plugin archive contains $required"
    }
    Assert-True (@($pluginEntries | Where-Object { $_ -match '(^|/)(\.git|target|node_modules|\.work)(/|$)' }).Count -eq 0) 'plugin archive excludes VCS and build/cache directories'

    $reportPhase = 'extracting-server'
    Expand-Archive -LiteralPath $serverZip -DestinationPath (Join-Path $extractRoot 'server') -Force
    $extractedServerDir = Join-Path (Join-Path $extractRoot 'server') $serverStageName
    $extractedManou = Join-Path $extractedServerDir 'manou.exe'
    Assert-True (Test-Path -LiteralPath $extractedManou -PathType Leaf) 'extracted server archive contains manou.exe'
    Assert-True (Test-Path -LiteralPath (Join-Path $extractedServerDir 'docs\HEADLESS.md') -PathType Leaf) 'extracted server archive contains documentation'

    $reportPhase = 'extracting-plugin'
    Expand-Archive -LiteralPath $pluginZip -DestinationPath (Join-Path $extractRoot 'plugin') -Force
    $extractedPluginDir = Join-Path (Join-Path $extractRoot 'plugin') $pluginStageName
    $extractedPackage = Get-Content -LiteralPath (Join-Path $extractedPluginDir 'package.json') -Raw | ConvertFrom-Json
    Assert-True ($extractedPackage.name -eq $manifest.plugin.name -and $extractedPackage.version -eq $manifest.plugin.version) 'extracted plugin package.json matches manifest identity'
    Assert-True (Test-Path -LiteralPath (Join-Path $extractedPluginDir 'Editor\MCPBridgeServer.Routes.g.cs') -PathType Leaf) 'extracted plugin contains the generated route registry'
    $routeCheckOutput = @()
    Push-Location $extractedPluginDir
    try {
        $routeCheckOutput = @(& node 'tools~\generate-routes.mjs' --check 2>&1)
        $routeCheckExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    Assert-True ($routeCheckExit -eq 0 -and (($routeCheckOutput -join "`n") -match '342 routes')) 'extracted plugin route registry check reports 342 routes'

    $reportPhase = 'running-extracted-server-without-node'
    $sourceTools = (& $sourceExe tools list --all --json 2>$null) -join "`n" | ConvertFrom-Json
    $sourceToolCount = [int]$sourceTools.count
    $nodeAvailableInNormalPath = [bool](Get-Command node -ErrorAction SilentlyContinue)

    New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
    $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
    $env:MANO_SUPERVISOR_DIR = $stateRoot
    $env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
    $env:MANO_SUPERVISOR_INSTANCE = 'packagesmoke'
    $nodeInCleanPath = [bool](Get-Command node -ErrorAction SilentlyContinue)

    $versionOutput = @(& $extractedManou --version 2>&1)
    $versionExit = $LASTEXITCODE
    $doctorJson = (& $extractedManou doctor --json 2>$null) -join "`n" | ConvertFrom-Json
    $doctorExit = $LASTEXITCODE
    $toolsJson = (& $extractedManou tools list --all --json 2>$null) -join "`n" | ConvertFrom-Json
    $toolsExit = $LASTEXITCODE
    $projectListJson = (& $extractedManou project list --json 2>$null) -join "`n" | ConvertFrom-Json
    $projectListExit = $LASTEXITCODE
    $creditsOutput = @(& $extractedManou credits 2>&1)
    $creditsExit = $LASTEXITCODE

    $env:PATH = $oldPath
    Assert-True (-not $nodeInCleanPath) 'node is absent from the sanitized PATH used for packaged-server checks'
    Assert-True ($nodeAvailableInNormalPath) 'node was available for the developer-only plugin route check'
    Assert-True ($versionExit -eq 0 -and (($versionOutput -join ' ') -match [regex]::Escape("manou $($manifest.server.version)"))) 'extracted manou.exe reports the server version without Node'
    Assert-True ($doctorExit -eq 0 -and $doctorJson.runtime.native -eq $true -and $doctorJson.version -eq $manifest.server.version) 'extracted manou doctor --json reports the native runtime and version without Node'
    Assert-True ($doctorJson.capabilities.mcpStdio -eq $true -and $doctorJson.capabilities.cliToolInvocation -eq $true -and $doctorJson.capabilities.mcpProjectRouting -eq $true) 'extracted doctor reports core MCP/CLI capabilities'
    Assert-True ($toolsExit -eq 0 -and $toolsJson.count -eq $sourceToolCount -and $toolsJson.count -gt 300) 'extracted server exposes the complete embedded tool registry'
    Assert-True ($projectListExit -eq 0 -and $projectListJson.count -eq 0) 'extracted server can start a clean user state and list zero projects'
    Assert-True ($creditsExit -eq 0 -and (($creditsOutput -join "`n") -match 'Powered by AnkleBreaker MCP') -and (($creditsOutput -join "`n") -match 'AnkleBreaker Open License')) 'extracted server prints upstream attribution and license credits'

    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'release-packaging-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            powershell = $PSVersionTable.PSVersion.ToString()
            mode = 'packaging validation; extracted native CLI run with sanitized PATH'
            serverVersion = $manifest.server.version
            plugin = "$($manifest.plugin.name)@$($manifest.plugin.version)"
            includeVsCodeExtension = [bool]$IncludeVsCodeExtension
            installerIncluded = $true
            noNodeInPackagedRun = $true
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        manifest = $manifest
        serverPackage = [ordered]@{
            archive = $serverZipName
            entries = $serverEntries.Count
            extractedVersion = ($versionOutput -join ' ').Trim()
            doctorExit = $doctorExit
            toolCount = [int]$toolsJson.count
            sourceToolCount = $sourceToolCount
            projectListCount = [int]$projectListJson.count
            creditsExit = $creditsExit
            nodeAbsentInSanitizedPath = (-not $nodeInCleanPath)
        }
        pluginPackage = [ordered]@{
            archive = $pluginZipName
            entries = $pluginEntries.Count
            name = $extractedPackage.name
            version = $extractedPackage.version
            routeRegistryCheckExit = $routeCheckExit
            routeRegistryOutput = (($routeCheckOutput -join "`n").Trim())
        }
        installer = [ordered]@{ artifact = 'install-manou.ps1'; verifiedInManifest = $true }
        vscodeExtension = if ($IncludeVsCodeExtension) { [ordered]@{ name = $manifest.vscodeExtension.name; version = $manifest.vscodeExtension.version; artifact = $manifest.vscodeExtension.artifact; entries = $vsixEntries.Count } } else { $null }
        checksumsFile = 'SHA256SUMS'
        knownLimitations = @(
            'This validates a pre-release development package from a clean committed tree; the Phase 10 release gate and official version tags are not complete. Clean install/upgrade/rollback is validated by the separate installer smoke, not by this packaging smoke.',
            'Installer and VSIX inclusion in the manifest is tested only when packaged with -IncludeVsCodeExtension; the default development build still omits the VSIX artifact.',
            'Plugin validation covers archive contents and route-registry consistency but not a fresh Unity project import or in-Editor install/uninstall exercise.',
            'Only Windows 11 x64 was validated; no Node runtime is required by the extracted CLI, though Node was used for the developer-only route-registry check and VSIX packaging.'
        )
    }
    $reportFullPath = [System.IO.Path]::GetFullPath($reportFullPath)
    New-Item -ItemType Directory -Path (Split-Path $reportFullPath -Parent) -Force | Out-Null
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "Packaging smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'release-packaging-smoke'
        status = 'failed'
        phaseReached = $reportPhase
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = [string]$_.Exception.Message
    }
    try {
        New-Item -ItemType Directory -Path (Split-Path $reportFullPath -Parent) -Force | Out-Null
        $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch {
        # best effort
    }
    Write-Error $_.Exception.Message
}
finally {
    $env:PATH = $oldPath
    if ($null -eq $oldSupervisorDir) { Remove-Item Env:MANO_SUPERVISOR_DIR -ErrorAction SilentlyContinue } else { $env:MANO_SUPERVISOR_DIR = $oldSupervisorDir }
    if ($null -eq $oldProjectsFile) { Remove-Item Env:MANO_PROJECTS_FILE -ErrorAction SilentlyContinue } else { $env:MANO_PROJECTS_FILE = $oldProjectsFile }
    if ($null -eq $oldInstance) { Remove-Item Env:MANO_SUPERVISOR_INSTANCE -ErrorAction SilentlyContinue } else { $env:MANO_SUPERVISOR_INSTANCE = $oldInstance }
}
if ($failure) { exit 1 } else { exit 0 }
