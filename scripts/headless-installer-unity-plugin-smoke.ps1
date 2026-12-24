param(
    [string]$ReleaseDir,
    [string]$BaseFixture = 'D:\ManoUnityMCP\.work\phase5-upm-fixture',
    [string]$WorkRoot = (Join-Path $PSScriptRoot '..\..\.work\installer-unity-plugin-smoke'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\installer-unity-plugin-smoke.json'),
    [string]$Installer = (Join-Path $PSScriptRoot 'install-manou.ps1')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

if ([string]::IsNullOrWhiteSpace($ReleaseDir)) { throw '-ReleaseDir is required.' }
$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseDir)
$baseFixture = [System.IO.Path]::GetFullPath($BaseFixture)
$workRootPath = [System.IO.Path]::GetFullPath($WorkRoot)
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$installerPath = [System.IO.Path]::GetFullPath($Installer)
$projectDir = Join-Path $workRootPath 'unity-plugin-project'
$installRoot = Join-Path $workRootPath 'Mano Install Root with spaces'
$stateRoot = Join-Path $workRootPath 'state'
$assertions = [System.Collections.Generic.List[object]]::new()
$results = [ordered]@{}
$failure = $null
$report = $null
$daemonStarted = $false
$savedEnv = @{}

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Invoke-Installer {
    param([string[]]$Arguments)
    $output = & pwsh -NoProfile -File $installerPath @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
    return [pscustomobject]@{ ExitCode = $exitCode; Text = $text }
}
function Invoke-Cli {
    param([string[]]$Arguments, [string]$Executable = '')
    if ([string]::IsNullOrWhiteSpace($Executable)) { throw 'Executable is required.' }
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $output = & $Executable @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    $watch.Stop()
    $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
    return [pscustomobject]@{ ExitCode = $exitCode; ElapsedMs = $watch.Elapsed.TotalMilliseconds; Text = $text }
}
function Wait-ForFileGone {
    param([string]$Path, [int]$TimeoutSeconds = 30)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Test-Path -LiteralPath $Path) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    return -not (Test-Path -LiteralPath $Path)
}
function Set-SemanticEnv {
    param([string]$Name, [string]$Value)
    if (-not $savedEnv.ContainsKey($Name)) { $savedEnv[$Name] = [Environment]::GetEnvironmentVariable($Name) }
    [Environment]::SetEnvironmentVariable($Name, $Value)
}
function Restore-SemanticEnv {
    foreach ($name in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $savedEnv[$name]) }
}

try {
    if (-not (Test-Path -LiteralPath $baseFixture -PathType Container)) { throw "Base fixture not found: $baseFixture" }
    if (-not (Test-Path -LiteralPath $releaseRoot -PathType Container)) { throw "Release dir not found: $releaseRoot" }
    if (Test-Path -LiteralPath $workRootPath) { Remove-Item -LiteralPath $workRootPath -Recurse -Force }
    New-Item -ItemType Directory -Path $workRootPath -Force | Out-Null

    $manifestPath = Join-Path $releaseRoot 'RELEASE-MANIFEST.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "Release manifest not found: $manifestPath" }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    Assert-True ($manifest.product -eq 'Mano Unity MCP' -and $null -ne $manifest.plugin) 'release manifest identifies the product and plugin'
    $pluginArtifact = @($manifest.artifacts) | Where-Object { $_.kind -eq 'upm-package-zip' } | Select-Object -First 1
    $serverArtifact = @($manifest.artifacts) | Where-Object { $_.kind -eq 'server-cli-win64-zip' } | Select-Object -First 1
    Assert-True ($null -ne $pluginArtifact -and $null -ne $serverArtifact) 'release manifest contains server and plugin artifacts'
    $pluginZip = Join-Path $releaseRoot ([string]$pluginArtifact.name)
    $serverZip = Join-Path $releaseRoot ([string]$serverArtifact.name)
    Assert-True ((Test-Path -LiteralPath $pluginZip -PathType Leaf) -and ((Get-Sha256 $pluginZip) -eq $pluginArtifact.sha256)) 'release plugin archive matches its manifest hash'
    $pluginName = [string]$manifest.plugin.name
    $pluginVersion = [string]$manifest.plugin.version
    $serverVersion = [string]$manifest.server.version

    # Prepare a disposable copy with no existing plugin package dependency so
    # the only plugin source is the one installed into Packages/ by the installer.
    $copyArgs = @($baseFixture, $projectDir, '/E', '/XD', 'Temp', 'Logs', 'Builds', 'UserSettings', '.vs', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    & robocopy @copyArgs | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy fixture copy failed with exit code $LASTEXITCODE" }
    Assert-True (Test-Path -LiteralPath (Join-Path $projectDir 'Packages\manifest.json') -PathType Leaf) 'disposable Unity project copy was prepared'
    $projectManifestPath = Join-Path $projectDir 'Packages\manifest.json'
    $projectManifest = Get-Content -LiteralPath $projectManifestPath -Raw | ConvertFrom-Json
    $removedManifestNames = @()
    foreach ($name in @($pluginName, 'com.anklebreaker.unity-mcp')) {
        if ($projectManifest.dependencies.PSObject.Properties.Name -contains $name) {
            $projectManifest.dependencies.PSObject.Properties.Remove($name)
            $removedManifestNames += $name
        }
    }
    $projectManifest | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $projectManifestPath -Encoding UTF8
    Assert-True ($removedManifestNames -contains $pluginName) 'fixture preparation removed the existing manifest plugin dependency'
    $packagesLockPath = Join-Path $projectDir 'Packages\packages-lock.json'
    if (Test-Path -LiteralPath $packagesLockPath -PathType Leaf) {
        $packagesLock = Get-Content -LiteralPath $packagesLockPath -Raw | ConvertFrom-Json
        foreach ($name in @($pluginName, 'com.anklebreaker.unity-mcp')) {
            if ($packagesLock.dependencies.PSObject.Properties.Name -contains $name) { $packagesLock.dependencies.PSObject.Properties.Remove($name) }
        }
        $packagesLock | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $packagesLockPath -Encoding UTF8
    }
    $removedAssemblies = 0
    $scriptAssemblies = Join-Path $projectDir 'Library\ScriptAssemblies'
    if (Test-Path -LiteralPath $scriptAssemblies) {
        foreach ($file in @(Get-ChildItem -LiteralPath $scriptAssemblies -File | Where-Object { $_.Name -match 'UnityMCP|Mano\.UnityMcp|ManoMcp' })) {
            Remove-Item -LiteralPath $file.FullName -Force
            $removedAssemblies += 1
        }
    }
    Assert-True ($removedAssemblies -gt 0) 'fixture preparation removed stale compiled plugin assemblies'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $projectDir 'Temp\UnityLockfile'))) 'disposable Unity project is not locked at test start'
    $embeddedDir = Join-Path $projectDir "Packages\$pluginName"
    Assert-True (-not (Test-Path -LiteralPath $embeddedDir)) 'disposable project starts with no embedded plugin package'

    # Conflict guard: an existing manifest plugin dependency must be refused before
    # any server version is installed.
    $conflictProject = Join-Path $workRootPath 'conflict-project'
    New-Item -ItemType Directory -Path (Join-Path $conflictProject 'Packages'), (Join-Path $conflictProject 'ProjectSettings') -Force | Out-Null
    $conflictManifest = [ordered]@{ dependencies = [ordered]@{} }
    $conflictManifest.dependencies[$pluginName] = '1.0.0'
    $conflictManifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $conflictProject 'Packages\manifest.json') -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $conflictProject 'ProjectSettings\ProjectVersion.txt') -Value 'm_EditorVersion: 6000.6.0f1' -Encoding ASCII
    $conflictRoot = Join-Path $workRootPath 'conflict-install-root'
    $conflictAttempt = Invoke-Installer @('-ReleaseDir', $releaseRoot, '-InstallRoot', $conflictRoot, '-InstallUnityPlugin', '-UnityProjectPath', $conflictProject)
    Assert-True ($conflictAttempt.ExitCode -ne 0 -and $conflictAttempt.Text -match 'already depends on') 'installer refuses a project manifest that already depends on the plugin'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $conflictRoot 'current.txt')) -and -not (Test-Path -LiteralPath (Join-Path $conflictRoot 'versions'))) 'refused plugin conflict installation did not create server state'
    $results.conflictGuard = [ordered]@{ refused = $true; noServerState = $true }

    $installArgs = @('-ReleaseDir', $releaseRoot, '-InstallRoot', $installRoot, '-InstallUnityPlugin', '-UnityProjectPath', $projectDir)
    $installA = Invoke-Installer $installArgs
    Assert-True ($installA.ExitCode -eq 0) "install of $serverVersion with embedded plugin exits 0"
    Assert-True ($installA.Text -match [regex]::Escape("Unity plugin: $pluginName@$pluginVersion embedded at $embeddedDir")) 'install output reports the embedded Unity plugin'
    Assert-True (Test-Path -LiteralPath (Join-Path $embeddedDir 'package.json') -PathType Leaf) 'embedded plugin package.json exists in the project Packages folder'
    $embeddedPackage = Get-Content -LiteralPath (Join-Path $embeddedDir 'package.json') -Raw | ConvertFrom-Json
    Assert-True ($embeddedPackage.name -eq $pluginName -and $embeddedPackage.version -eq $pluginVersion) 'embedded plugin identity matches the release manifest'
    Assert-True (Test-Path -LiteralPath (Join-Path $embeddedDir 'package.json.meta') -PathType Leaf) 'embedded plugin preserves its imported .meta files'
    $manifestAfterInstall = Get-Content -LiteralPath $projectManifestPath -Raw | ConvertFrom-Json
    Assert-True (-not ($manifestAfterInstall.dependencies.PSObject.Properties.Name -contains $pluginName)) 'embedded installer leaves no duplicate manifest dependency for the plugin'
    $marker = Get-Content -LiteralPath (Join-Path $installRoot 'install.json') -Raw | ConvertFrom-Json
    Assert-True ($marker.PSObject.Properties.Name -contains 'unityPlugin' -and $marker.unityPlugin.name -eq $pluginName -and $marker.unityPlugin.version -eq $pluginVersion) 'install marker records the embedded Unity plugin identity'
    Assert-True ($marker.unityPlugin.projectPath -eq $projectDir -and $marker.unityPlugin.embeddedPath -eq $embeddedDir) 'install marker records the Unity project and embedded path'
    $strayDirs = @(Get-ChildItem -LiteralPath (Join-Path $projectDir 'Packages') -Directory -Force | Where-Object { $_.Name -like '.mano-stage-*' -or $_.Name -like '.mano-backup-*' })
    Assert-True ($strayDirs.Count -eq 0) 'installer cleans its plugin staging/backup directories'
    $results.install = [ordered]@{ serverVersion = $serverVersion; plugin = "$pluginName@$pluginVersion"; embeddedPath = "Packages/$pluginName"; manifestDependencyRemoved = ($removedManifestNames -contains $pluginName); removedCompiledAssemblies = $removedAssemblies }

    # Start a managed worker against the copied project. This proves Unity 6
    # actually loads the embedded package installed through the manifest swap.
    Set-SemanticEnv 'MANO_SUPERVISOR_DIR' $stateRoot
    Set-SemanticEnv 'MANO_PROJECTS_FILE' (Join-Path $stateRoot 'projects.json')
    Set-SemanticEnv 'MANO_SUPERVISOR_INSTANCE' 'upminstall'
    Set-SemanticEnv 'MANO_IDLE_CHECK_MS' '1000'
    Set-SemanticEnv 'MANO_WORKER_IDLE_MS' '1200000'
    Set-SemanticEnv 'MANO_WORKER_STARTUP_TIMEOUT_MS' '1500000'
    Set-SemanticEnv 'UNITY_BRIDGE_TIMEOUT' '900000'
    $installedWrapper = Join-Path $installRoot 'bin\manou.cmd'
    Assert-True (Test-Path -LiteralPath $installedWrapper -PathType Leaf) 'installed wrapper is available for worker verification'
    $projectAdd = Invoke-Cli -Executable $installedWrapper -Arguments @('project', 'add', '--path', $projectDir, '--json')
    Assert-True ($projectAdd.ExitCode -eq 0) 'installed CLI registers the plugin-installed Unity project'
    $projectName = ($projectAdd.Text | ConvertFrom-Json).name
    $workerStart = Invoke-Cli -Executable $installedWrapper -Arguments @('worker', 'start', '--project', $projectName, '--mode', 'batch-gpu', '--policy', 'warm', '--json')
    $daemonStarted = $true
    Assert-True ($workerStart.ExitCode -eq 0) 'managed Unity worker starts with the embedded plugin installed'
    $worker = ($workerStart.Text | ConvertFrom-Json).worker
    Assert-True ($worker.state -eq 'READY' -and $worker.mode -eq 'batch-gpu') 'managed worker reaches READY in batch-gpu mode'
    Assert-True ($worker.pluginVersion -eq $pluginVersion) "managed worker reports plugin version $pluginVersion from the embedded package"
    $editorState = Invoke-Cli -Executable $installedWrapper -Arguments @('call', 'unity_editor_state', '--project', $projectName, '--json')
    Assert-True ($editorState.ExitCode -eq 0 -and $editorState.Text -match 'unityVersion' -and $editorState.Text -match '6000\.6\.0f1') 'embedded-package bridge serves unity_editor_state'
    $results.workerVerification = [ordered]@{ projectName = $projectName; startupMs = [math]::Round($workerStart.ElapsedMs, 3); state = $worker.state; pluginVersion = $worker.pluginVersion; editorStateSucceeded = $true }
    $stopWorker = Invoke-Cli -Executable $installedWrapper -Arguments @('worker', 'stop', '--project', $projectName, '--json')
    Assert-True ($stopWorker.ExitCode -eq 0) 'managed worker stops cleanly after embedded plugin verification'
    $null = Wait-ForFileGone -Path (Join-Path $projectDir 'Temp\UnityLockfile') -TimeoutSeconds 30
    $daemonStop = Invoke-Cli -Executable $installedWrapper -Arguments @('daemon', 'stop', '--discard-unsaved', '--json')
    $daemonStarted = $false
    Start-Sleep -Milliseconds 500

    # Synthetic second release: same real archives, synthetic server version.
    $releaseB = Join-Path $workRootPath 'release-upgrade-test'
    New-Item -ItemType Directory -Path $releaseB -Force | Out-Null
    Copy-Item -LiteralPath $serverZip -Destination (Join-Path $releaseB $serverArtifact.name)
    Copy-Item -LiteralPath $pluginZip -Destination (Join-Path $releaseB $pluginArtifact.name)
    foreach ($vsixFile in @(Get-ChildItem -LiteralPath $releaseRoot -File -Filter '*.vsix' -ErrorAction SilentlyContinue)) {
        Copy-Item -LiteralPath $vsixFile.FullName -Destination (Join-Path $releaseB $vsixFile.Name)
    }
    $manifestB = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $manifestB.server.version = '9.9.9-installer-test'
    $manifestB.releaseStage = 'installer-mechanics-test'
    $manifestB.notes = 'Synthetic installer upgrade/rollback fixture; reuses the real server/plugin archives. Not a product release.'
    $manifestB | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $releaseB 'RELEASE-MANIFEST.json') -Encoding UTF8

    $withoutFlag = Invoke-Installer @('-ReleaseDir', $releaseB, '-InstallRoot', $installRoot)
    Assert-True ($withoutFlag.ExitCode -ne 0 -and $withoutFlag.Text -match 'manages an embedded Unity plugin') 'upgrade without the Unity plugin flag is refused to avoid a mismatched pair'
    $upgrade = Invoke-Installer @('-ReleaseDir', $releaseB, '-InstallRoot', $installRoot, '-InstallUnityPlugin', '-UnityProjectPath', $projectDir)
    Assert-True ($upgrade.ExitCode -eq 0) 'upgrade with the Unity plugin flag exits 0'
    Assert-True (Test-Path -LiteralPath (Join-Path $embeddedDir 'package.json') -PathType Leaf) 'upgrade keeps the embedded Unity plugin package in place'
    $currentB = (Get-Content -LiteralPath (Join-Path $installRoot 'current.txt') -Raw).Trim()
    Assert-True ($currentB -eq '9.9.9-installer-test') 'upgrade switches the server current pointer'

    $rollback = Invoke-Installer @('-InstallRoot', $installRoot, '-Rollback')
    Assert-True ($rollback.ExitCode -eq 0) 'rollback exits 0 with an embedded Unity plugin'
    Assert-True ($rollback.Text -match 'Synchronized embedded Unity plugin' -and $rollback.Text -match [regex]::Escape("$pluginName@$pluginVersion")) 'rollback reports synchronizing the embedded plugin to the target version'
    Assert-True (Test-Path -LiteralPath (Join-Path $embeddedDir 'package.json') -PathType Leaf) 'rollback leaves a valid embedded plugin package'
    $currentAfterRollback = (Get-Content -LiteralPath (Join-Path $installRoot 'current.txt') -Raw).Trim()
    Assert-True ($currentAfterRollback -eq $serverVersion) 'rollback restores the original server version'
    $results.rollback = [ordered]@{ syntheticUpgradeVersion = '9.9.9-installer-test'; withoutFlagRefused = $true; rollbackSyncedPlugin = $true; current = $currentAfterRollback; note = 'Both releases use plugin 2.42.0; version-switch of differing plugin payloads was not exercised.' }

    $uninstall = Invoke-Installer @('-InstallRoot', $installRoot, '-Uninstall')
    Assert-True ($uninstall.ExitCode -eq 0) 'uninstall exits 0 with an embedded Unity plugin'
    Assert-True ($uninstall.Text -match [regex]::Escape("Removed embedded Unity plugin $pluginName@$pluginVersion")) 'uninstall output reports removing the embedded Unity plugin'
    Assert-True (-not (Test-Path -LiteralPath $embeddedDir)) 'uninstall removes the embedded Unity plugin package'
    $manifestAfterUninstall = Get-Content -LiteralPath $projectManifestPath -Raw | ConvertFrom-Json
    Assert-True (-not ($manifestAfterUninstall.dependencies.PSObject.Properties.Name -contains $pluginName)) 'uninstall leaves no plugin dependency in the project manifest'
    $strayAfterUninstall = @(Get-ChildItem -LiteralPath (Join-Path $projectDir 'Packages') -Directory -Force | Where-Object { $_.Name -like '.mano-stage-*' -or $_.Name -like '.mano-backup-*' })
    Assert-True ($strayAfterUninstall.Count -eq 0) 'uninstall leaves no plugin staging/backup directories'
    $results.uninstall = [ordered]@{ embeddedRemoved = $true; manifestClean = $true; strayDirectories = 0 }

    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'installer-unity-plugin-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            powershell = $PSVersionTable.PSVersion.ToString()
            unity = '6000.6.0f1'
            releaseStage = [string]$manifest.releaseStage
            releaseEligible = [bool]$manifest.releaseEligible
            serverVersion = $serverVersion
            plugin = "$pluginName@$pluginVersion"
            fixtureCopy = 'phase5-upm-fixture copy with plugin dependency/lock removed and stale plugin assemblies deleted'
            installRootPath = 'temporary path containing spaces'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        results = $results
        limitations = @(
            'The fixture copy inherits a warmed Unity Library; the installer smoke deliberately removes existing manifest/lock plugin entries and compiled plugin assemblies to prove the embedded package is loaded, but this is not a cold Unity install.',
            'Only Unity 6000.6.0f1 and plugin 2.42.0 were used. The synthetic upgrade reuses the same plugin 2.42.0 payload, so rollback sync of differing plugin versions is not proven; rollback refusal/synchronization mechanics were exercised.',
            'The installer does not modify Packages/manifest.json for the embedded package and refuses projects that already have a manifest dependency or legacy embedded package; users must migrate/remove those manually.',
            'The Unity project remains on disk in the work directory after the test; the server install root is uninstalled. No user project was touched.',
            'The installer does not verify that a Unity Editor process is closed except by refusing when Temp/UnityLockfile exists; the worker used here was stopped before uninstall.'
        )
    }
    $reportDir = Split-Path -Parent $reportFullPath
    if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
    $report | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "Installer Unity-plugin smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    try {
        $reportDir = Split-Path -Parent $reportFullPath
        if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
        [ordered]@{
            schemaVersion = 1; phase = 9; component = 'installer-unity-plugin-smoke'; status = 'failed'
            assertions = @($assertions | ForEach-Object { $_.label }); assertionsPassed = $assertions.Count
            error = [string]$_.Exception.Message
        } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch { }
}
finally {
    try {
        if ($daemonStarted -and (Test-Path -LiteralPath $stateRoot)) {
            $cleanupExe = if (Test-Path -LiteralPath (Join-Path $installRoot 'bin\manou.cmd')) { Join-Path $installRoot 'bin\manou.cmd' } else { $null }
            if ($cleanupExe) { Invoke-Cli -Executable $cleanupExe -Arguments @('daemon', 'stop', '--discard-unsaved', '--json') | Out-Null }
        }
    } catch { }
    Restore-SemanticEnv
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
