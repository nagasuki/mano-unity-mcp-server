param(
    [string]$ReleaseDir,
    [string]$WorkRoot = (Join-Path $PSScriptRoot '..\..\.work\installer-smoke'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\installer-smoke.json'),
    [string]$VsCodeVsix = '',
    [string]$CodeCli = 'code',
    [string]$Installer = (Join-Path $PSScriptRoot 'install-manou.ps1')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

if ([string]::IsNullOrWhiteSpace($ReleaseDir)) { throw '-ReleaseDir is required.' }
$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseDir)
$installerPath = [System.IO.Path]::GetFullPath($Installer)
$workRoot = [System.IO.Path]::GetFullPath($WorkRoot)
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$markerProduct = 'ManoUnityMCP-ServerInstaller'
$assertions = [System.Collections.Generic.List[object]]::new()
$results = [ordered]@{}
$failure = $null
$report = $null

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
function Invoke-WrapperWithSanitizedPath {
    param([string]$Wrapper, [string[]]$Arguments)
    $savedPath = $env:PATH
    $savedNodePath = $env:NODE_PATH
    try {
        $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
        $env:NODE_PATH = ''
        $output = & $Wrapper @Arguments 2>$null
        $exitCode = $LASTEXITCODE
        $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
        return [pscustomobject]@{ ExitCode = $exitCode; Text = $text; Path = $env:PATH; NodePath = $env:NODE_PATH }
    } finally {
        $env:PATH = $savedPath
        $env:NODE_PATH = $savedNodePath
    }
}
function Get-RelativeInstallPath {
    param([string]$Root, [string]$Path)
    $prefix = $Root.TrimEnd('\') + '\'
    if ($Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $Path.Substring($prefix.Length).Replace('\', '/')
    }
    return $Path
}
function Get-VsixPackageInfo {
    param([string]$Path)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entry = $archive.GetEntry('extension/package.json')
        if ($null -eq $entry) { return $null }
        $reader = New-Object System.IO.StreamReader($entry.Open())
        try { return ($reader.ReadToEnd() | ConvertFrom-Json) } finally { $reader.Close() }
    } finally {
        $archive.Dispose()
    }
}
function Get-CodeExtensionList {
    param([string]$Executable, [string]$ExtensionsDir, [string]$UserDataDir)
    $listed = & $Executable --extensions-dir $ExtensionsDir --user-data-dir $UserDataDir --list-extensions --show-versions 2>&1
    $exitCode = $LASTEXITCODE
    $lines = @($listed | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    return [pscustomobject]@{ ExitCode = $exitCode; Lines = $lines; Text = ($lines -join "`n") }
}

try {
    if (Test-Path -LiteralPath $workRoot) { Remove-Item -LiteralPath $workRoot -Recurse -Force }
    New-Item -ItemType Directory -Path $workRoot -Force | Out-Null

    $manifestPath = Join-Path $releaseRoot 'RELEASE-MANIFEST.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "Release manifest not found: $manifestPath" }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    Assert-True ($manifest.product -eq 'Mano Unity MCP') 'release manifest product is Mano Unity MCP'
    $versionA = [string]$manifest.server.version
    $serverArtifact = @($manifest.artifacts) | Where-Object { $_.kind -eq 'server-cli-win64-zip' } | Select-Object -First 1
    $pluginArtifact = @($manifest.artifacts) | Where-Object { $_.kind -eq 'upm-package-zip' } | Select-Object -First 1
    Assert-True ($null -ne $serverArtifact -and $null -ne $pluginArtifact) 'release manifest lists server and plugin artifacts'
    $serverZip = Join-Path $releaseRoot $serverArtifact.name
    $pluginZip = Join-Path $releaseRoot $pluginArtifact.name
    Assert-True (Test-Path -LiteralPath $serverZip -PathType Leaf) 'server zip exists in release dir'
    Assert-True (Test-Path -LiteralPath $pluginZip -PathType Leaf) 'plugin zip exists in release dir'
    Assert-True ((Get-Sha256 $serverZip) -eq $serverArtifact.sha256) 'server zip matches manifest SHA-256 before install'
    Assert-True ((Get-Sha256 $pluginZip) -eq $pluginArtifact.sha256) 'plugin zip matches manifest SHA-256 before install'

    $manifestVsixArtifact = @($manifest.artifacts) | Where-Object { $_.kind -eq 'vscode-extension-vsix' } | Select-Object -First 1
    $vsixPath = $null
    $vsixArg = $null
    $vsixStagingMode = 'none'
    if ($null -ne $manifestVsixArtifact) {
        $vsixPath = Join-Path $releaseRoot ([string]$manifestVsixArtifact.name)
        Assert-True (Test-Path -LiteralPath $vsixPath -PathType Leaf) 'manifest-listed VSIX exists for installer auto-staging'
        Assert-True ((Get-Sha256 $vsixPath) -eq ([string]$manifestVsixArtifact.sha256).ToLowerInvariant()) 'manifest-listed VSIX matches its manifest SHA-256'
        $vsixStagingMode = 'manifest-auto'
    } elseif (-not [string]::IsNullOrWhiteSpace($VsCodeVsix)) {
        $vsixPath = [System.IO.Path]::GetFullPath($VsCodeVsix)
        Assert-True (Test-Path -LiteralPath $vsixPath -PathType Leaf) 'explicit VSIX exists for installer payload test'
        $vsixArg = $vsixPath
        $vsixStagingMode = 'explicit-arg'
    } else {
        $vsixCandidates = @(Get-ChildItem -LiteralPath $releaseRoot -File -Filter '*.vsix' -ErrorAction SilentlyContinue)
        if ($vsixCandidates.Count -eq 1) {
            $vsixPath = $vsixCandidates[0].FullName
            $vsixArg = $vsixPath
            $vsixStagingMode = 'explicit-arg'
        }
    }
    $vsixSha = if ($null -ne $vsixPath) { Get-Sha256 $vsixPath } else { $null }

    $codeExecutable = $null
    $codeCommand = Get-Command $CodeCli -ErrorAction SilentlyContinue
    if ($null -ne $codeCommand) { $codeExecutable = $codeCommand.Source }
    $vsixPackage = if ($null -ne $vsixPath) { Get-VsixPackageInfo $vsixPath } else { $null }
    $extensionInstall = ($null -ne $vsixPath -and $null -ne $codeExecutable -and $null -ne $vsixPackage)
    $extensionsDir = Join-Path $workRoot 'vscode-extensions'
    $userDataDir = Join-Path $workRoot 'vscode-user-data'

    $installRoot = Join-Path $workRoot 'Mano Install Root with spaces'
    $installArgs = @('-ReleaseDir', $releaseRoot, '-InstallRoot', $installRoot)
    if ($null -ne $vsixArg) { $installArgs += @('-VsCodeVsix', $vsixArg) }
    if ($extensionInstall) {
        $installArgs += @('-InstallVsCodeExtension', '-CodeCli', $codeExecutable, '-VsCodeExtensionsDir', $extensionsDir, '-VsCodeUserDataDir', $userDataDir)
    }
    $installA = Invoke-Installer $installArgs
    Assert-True ($installA.ExitCode -eq 0) "clean install of $versionA exits 0"
    Assert-True ($installA.Text -match 'Installed Mano Unity MCP CLI') 'install output reports installation'
    Assert-True ($installA.Text -match 'releaseEligible:false|pre-release/development package') 'installer warns when the package is pre-release'
    $currentA = (Get-Content -LiteralPath (Join-Path $installRoot 'current.txt') -Raw).Trim()
    Assert-True ($currentA -eq $versionA) 'current pointer is set to the installed version'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installRoot 'previous.txt'))) 'first install has no previous version'
    $marker = Get-Content -LiteralPath (Join-Path $installRoot 'install.json') -Raw | ConvertFrom-Json
    Assert-True ($marker.product -eq $markerProduct -and $marker.current -eq $versionA) 'install marker records ownership and current version'
    $markerRecordA = @($marker.versions) | Where-Object { $_.version -eq $versionA } | Select-Object -First 1
    Assert-True ($null -ne $markerRecordA -and $markerRecordA.pluginVersion -eq $manifest.plugin.version) 'install marker records the paired plugin version'
    if ($null -ne $vsixPath) {
        Assert-True ($markerRecordA.vsix -eq [System.IO.Path]::GetFileName($vsixPath) -and $markerRecordA.vsixSha256 -eq $vsixSha) 'install marker records the VSIX payload name and SHA-256'
    }
    if ($extensionInstall) {
        $expectedExtensionId = "$($vsixPackage.publisher).$($vsixPackage.name)"
        $expectedExtensionVersion = [string]$vsixPackage.version
        $expectedListed = "$expectedExtensionId@$expectedExtensionVersion"
        Assert-True ($installA.Text -match [regex]::Escape("VS Code extension: $expectedListed installed")) 'install output reports the installed VS Code extension'
        Assert-True ($marker.PSObject.Properties.Name -contains 'vscodeExtension' -and $marker.vscodeExtension.id -eq $expectedExtensionId -and $marker.vscodeExtension.version -eq $expectedExtensionVersion) 'install marker records the installed VS Code extension identity'
        $listedAfterInstall = Get-CodeExtensionList -Executable $codeExecutable -ExtensionsDir $extensionsDir -UserDataDir $userDataDir
        Assert-True ($listedAfterInstall.ExitCode -eq 0 -and ($listedAfterInstall.Lines -contains $expectedListed)) 'installed VS Code extension appears in the isolated profile list'
        $installedExtensionDir = Join-Path $extensionsDir "$expectedExtensionId-$expectedExtensionVersion"
        Assert-True (Test-Path -LiteralPath (Join-Path $installedExtensionDir 'extension.js') -PathType Leaf) 'installed VS Code extension directory contains extension.js'
    }
    $serverExeA = Join-Path $installRoot "versions\$versionA\manou.exe"
    Assert-True (Test-Path -LiteralPath $serverExeA -PathType Leaf) 'server executable is extracted under versions/<version>'
    Assert-True (Test-Path -LiteralPath (Join-Path $installRoot "versions\$versionA\LICENSE") -PathType Leaf) 'server archive license is installed with the payload'
    Assert-True (Test-Path -LiteralPath (Join-Path $installRoot "versions\$versionA\NOTICE") -PathType Leaf) 'server archive notice is installed with the payload'
    $installedPlugin = Join-Path $installRoot "payloads\$versionA\$($pluginArtifact.name)"
    Assert-True (Test-Path -LiteralPath $installedPlugin -PathType Leaf) 'plugin zip payload is staged with the install'
    Assert-True ((Get-Sha256 $installedPlugin) -eq $pluginArtifact.sha256) 'staged plugin zip matches the manifest hash'
    if ($null -ne $vsixPath) {
        $installedVsix = Join-Path $installRoot "payloads\$versionA\$([System.IO.Path]::GetFileName($vsixPath))"
        $vsixStageLabel = if ($vsixStagingMode -eq 'manifest-auto') { 'from the manifest' } else { 'when supplied explicitly' }
        Assert-True (Test-Path -LiteralPath $installedVsix -PathType Leaf) "VSIX payload is staged with the install $vsixStageLabel"
        Assert-True ((Get-Sha256 $installedVsix) -eq $vsixSha) 'staged VSIX matches the source hash'
    }
    $wrapperA = Join-Path $installRoot 'bin\manou.cmd'
    Assert-True (Test-Path -LiteralPath $wrapperA -PathType Leaf) 'wrapper is created under bin/'
    $versionRun = Invoke-WrapperWithSanitizedPath -Wrapper $wrapperA -Arguments @('--version')
    $expectedVersionText = "manou $versionA"
    Assert-True ($versionRun.ExitCode -eq 0 -and $versionRun.Text.Trim() -eq $expectedVersionText) 'installed wrapper reports the expected CLI version with Node/npm absent from PATH'
    Assert-True ((@($versionRun.Path -split ';') | Where-Object { $_ -match '(?i)node|npm' }).Count -eq 0) 'clean-install version check used a PATH without Node/npm entries'
    $doctorRun = Invoke-WrapperWithSanitizedPath -Wrapper $wrapperA -Arguments @('doctor', '--json')
    Assert-True ($doctorRun.ExitCode -eq 0) 'installed wrapper doctor exits 0 without Node/npm on PATH'
    $doctor = $doctorRun.Text | ConvertFrom-Json
    Assert-True ($doctor.runtime.native -eq $true -and $doctor.runtime.nodeRequired -eq $false) 'installed doctor reports native runtime with no Node requirement'
    Assert-True ($doctor.registry.declaredTools -eq 349) 'installed doctor reports the embedded 349-tool registry'
    Assert-True ($doctor.runtime.executable -eq $serverExeA) 'installed doctor reports the executable from the selected version directory'
    $results.cleanInstall = [ordered]@{
        version = $versionA
        installedServer = Get-RelativeInstallPath $installRoot $serverExeA
        wrapper = Get-RelativeInstallPath $installRoot $wrapperA
        pluginPayload = Get-RelativeInstallPath $installRoot $installedPlugin
        vsixPayload = if ($null -ne $vsixPath) { Get-RelativeInstallPath $installRoot (Join-Path $installRoot "payloads\$versionA\$([System.IO.Path]::GetFileName($vsixPath))") } else { $null }
        vsCodeExtension = if ($extensionInstall) { [ordered]@{ id = "$($vsixPackage.publisher).$($vsixPackage.name)"; version = [string]$vsixPackage.version; installed = $true; isolatedProfile = $true } } else { [ordered]@{ installed = $false; reason = 'VSIX or VS Code CLI unavailable' } }
        noNodePathCheck = [ordered]@{ path = '<System32;Windows only>'; versionOutput = $versionRun.Text.Trim(); doctorExecutable = '<versions>/<version>/manou.exe'; nodeRequired = $doctor.runtime.nodeRequired; declaredTools = $doctor.registry.declaredTools }
    }

    # Synthetic second version for upgrade/rollback mechanics: reuse the real
    # archive but change only the manifest version and a test-only artifact
    # label/version. This is explicitly not a real product release.
    $versionB = '9.9.9-installer-test'
    $releaseB = Join-Path $workRoot 'release-upgrade-test'
    New-Item -ItemType Directory -Path $releaseB -Force | Out-Null
    Copy-Item -LiteralPath $serverZip -Destination (Join-Path $releaseB $serverArtifact.name)
    Copy-Item -LiteralPath $pluginZip -Destination (Join-Path $releaseB $pluginArtifact.name)
    if ($null -ne $manifestVsixArtifact) {
        Copy-Item -LiteralPath (Join-Path $releaseRoot ([string]$manifestVsixArtifact.name)) -Destination (Join-Path $releaseB ([string]$manifestVsixArtifact.name))
    }
    $manifestB = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $manifestB.server.version = $versionB
    $manifestB.releaseStage = 'installer-mechanics-test'
    $manifestB.notes = 'Synthetic installer upgrade/rollback fixture; reuses the real server/plugin archives from release A. Not a product release.'
    $manifestB | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $releaseB 'RELEASE-MANIFEST.json') -Encoding UTF8
    $installB = Invoke-Installer @('-ReleaseDir', $releaseB, '-InstallRoot', $installRoot)
    Assert-True ($installB.ExitCode -eq 0) 'upgrade install of synthetic second version exits 0'
    $currentB = (Get-Content -LiteralPath (Join-Path $installRoot 'current.txt') -Raw).Trim()
    $previousAfterB = (Get-Content -LiteralPath (Join-Path $installRoot 'previous.txt') -Raw).Trim()
    Assert-True ($currentB -eq $versionB -and $previousAfterB -eq $versionA) 'upgrade updates current pointer and records the previous version'
    Assert-True (Test-Path -LiteralPath (Join-Path $installRoot "versions\$versionB\manou.exe") -PathType Leaf) 'upgraded version directory contains the server executable'
    $doctorB = (Invoke-WrapperWithSanitizedPath -Wrapper $wrapperA -Arguments @('doctor', '--json')).Text | ConvertFrom-Json
    Assert-True ($doctorB.runtime.executable -eq (Join-Path $installRoot "versions\$versionB\manou.exe")) 'wrapper resolves to the upgraded version directory'
    if ($extensionInstall) {
        $markerAfterB = Get-Content -LiteralPath (Join-Path $installRoot 'install.json') -Raw | ConvertFrom-Json
        Assert-True ($markerAfterB.PSObject.Properties.Name -contains 'vscodeExtension' -and $markerAfterB.vscodeExtension.id -eq $expectedExtensionId) 'upgrade without the extension flag preserves installed VS Code extension state'
        $listedAfterUpgrade = Get-CodeExtensionList -Executable $codeExecutable -ExtensionsDir $extensionsDir -UserDataDir $userDataDir
        Assert-True ($listedAfterUpgrade.ExitCode -eq 0 -and ($listedAfterUpgrade.Lines -contains $expectedListed)) 'VS Code extension remains installed across an upgrade without the flag'
    }
    if ($null -ne $manifestVsixArtifact) {
        $installedVsixB = Join-Path $installRoot "payloads\$versionB\$([string]$manifestVsixArtifact.name)"
        Assert-True (Test-Path -LiteralPath $installedVsixB -PathType Leaf) 'upgrade auto-stages the manifest-listed VSIX payload'
        Assert-True ((Get-Sha256 $installedVsixB) -eq $vsixSha) 'auto-staged VSIX on upgrade matches the manifest hash'
    }
    $results.upgrade = [ordered]@{ syntheticVersion = $versionB; syntheticManifest = 'RELEASE-MANIFEST.json in release-upgrade-test'; current = $currentB; previous = $previousAfterB; wrapperExecutable = '<versions>/<synthetic-version>/manou.exe'; vsixAutoStaged = ($null -ne $manifestVsixArtifact) }

    $rollback = Invoke-Installer @('-InstallRoot', $installRoot, '-Rollback')
    Assert-True ($rollback.ExitCode -eq 0) 'rollback exits 0'
    $currentAfterRollback = (Get-Content -LiteralPath (Join-Path $installRoot 'current.txt') -Raw).Trim()
    $previousAfterRollback = (Get-Content -LiteralPath (Join-Path $installRoot 'previous.txt') -Raw).Trim()
    Assert-True ($currentAfterRollback -eq $versionA -and $previousAfterRollback -eq $versionB) 'rollback swaps current and previous pointers'
    $doctorAfterRollback = (Invoke-WrapperWithSanitizedPath -Wrapper $wrapperA -Arguments @('doctor', '--json')).Text | ConvertFrom-Json
    Assert-True ($doctorAfterRollback.runtime.executable -eq $serverExeA) 'wrapper resolves back to the original/previous version directory after rollback'
    $results.rollback = [ordered]@{ current = $currentAfterRollback; previous = $previousAfterRollback; wrapperExecutable = Get-RelativeInstallPath $installRoot $serverExeA }

    # Uninstall must remove only installer-owned files and preserve unrelated content.
    $unrelatedPath = Join-Path $installRoot 'unrelated-user-file.txt'
    Set-Content -LiteralPath $unrelatedPath -Value 'keep me' -Encoding UTF8
    $uninstall = Invoke-Installer @('-InstallRoot', $installRoot, '-Uninstall')
    Assert-True ($uninstall.ExitCode -eq 0) 'uninstall exits 0'
    Assert-True (-not (Test-Path -LiteralPath $wrapperA)) 'uninstall removes the launcher wrapper'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installRoot 'versions'))) 'uninstall removes versioned server payloads'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installRoot 'payloads'))) 'uninstall removes plugin/VSIX payloads'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installRoot 'current.txt')) -and -not (Test-Path -LiteralPath (Join-Path $installRoot 'previous.txt'))) 'uninstall removes version pointers'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installRoot 'install.json'))) 'uninstall removes the install marker'
    Assert-True (Test-Path -LiteralPath $unrelatedPath -PathType Leaf) 'uninstall preserves unrelated files in the install root'
    if ($extensionInstall) {
        Assert-True ($uninstall.Text -match 'Uninstalled VS Code extension') 'uninstall output reports removal of the VS Code extension'
        $listedAfterUninstall = Get-CodeExtensionList -Executable $codeExecutable -ExtensionsDir $extensionsDir -UserDataDir $userDataDir
        Assert-True ($listedAfterUninstall.ExitCode -eq 0 -and ($listedAfterUninstall.Lines -notcontains $expectedListed)) 'VS Code extension is removed from the isolated profile after uninstall'
    }
    $remainingNames = @(Get-ChildItem -LiteralPath $installRoot -Force | ForEach-Object { $_.Name }) -join ', '
    $results.uninstall = [ordered]@{ removedOwnedPayloads = $true; preservedUnrelatedFile = $true; extensionRemoved = $extensionInstall; rootLeftWithUnrelatedOnly = $remainingNames }

    # Unowned layout with a versions directory but no marker must be refused.
    $unownedRoot = Join-Path $workRoot 'unowned install root'
    New-Item -ItemType Directory -Path (Join-Path $unownedRoot 'versions') -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $unownedRoot 'versions\dummy.txt') -Value 'not owned' -Encoding UTF8
    $unownedAttempt = Invoke-Installer @('-ReleaseDir', $releaseRoot, '-InstallRoot', $unownedRoot)
    Assert-True ($unownedAttempt.ExitCode -ne 0 -and $unownedAttempt.Text -match 'no installer marker|Refusing to modify an unowned') 'installer refuses to modify an unowned Mano layout'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $unownedRoot 'install.json'))) 'refused unowned install did not create a marker'
    $results.unownedProtection = [ordered]@{ refused = $true; markerNotCreated = $true }

    # Hash mismatch must fail before extracting or writing state.
    $tamperedRelease = Join-Path $workRoot 'tampered-release'
    New-Item -ItemType Directory -Path $tamperedRelease -Force | Out-Null
    $badServerName = 'server-tampered.zip'
    Set-Content -LiteralPath (Join-Path $tamperedRelease $badServerName) -Value 'not a real server archive' -Encoding UTF8
    $badManifest = [ordered]@{
        schemaVersion = 1; product = 'Mano Unity MCP'; releaseStage = 'installer-mechanics-test'; releaseEligible = $false;
        server = [ordered]@{ version = '0.0.0-tampered-test' };
        artifacts = @([ordered]@{ name = $badServerName; kind = 'server-cli-win64-zip'; bytes = 1; sha256 = ('0' * 64) })
    }
    $badManifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $tamperedRelease 'RELEASE-MANIFEST.json') -Encoding UTF8
    $tamperedRoot = Join-Path $workRoot 'tampered install root'
    $tamperedAttempt = Invoke-Installer @('-ReleaseDir', $tamperedRelease, '-InstallRoot', $tamperedRoot)
    Assert-True ($tamperedAttempt.ExitCode -ne 0 -and $tamperedAttempt.Text -match 'SHA-256 mismatch') 'installer rejects a server archive whose hash differs from the manifest'
    Assert-True (-not (Test-Path -LiteralPath $tamperedRoot)) 'rejected hash does not create an install root'
    $results.hashVerification = [ordered]@{ rejectedTamperedServer = $true; noInstallRootCreated = $true }

    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'installer-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            powershell = $PSVersionTable.PSVersion.ToString()
            installer = 'scripts/install-manou.ps1'
            releaseStage = [string]$manifest.releaseStage
            releaseEligible = [bool]$manifest.releaseEligible
            serverVersion = $versionA
            pluginVersion = [string]$manifest.plugin.version
            pluginArtifactSha256 = [string]$pluginArtifact.sha256
            vsixIncluded = ($null -ne $vsixPath)
            vsixSha256 = $vsixSha
            vsixStagingMode = $vsixStagingMode
            codeCliAvailable = ($null -ne $codeExecutable)
            codeCliVersion = if ($null -ne $codeExecutable) { ((& $codeExecutable --version 2>$null) | Select-Object -First 1) } else { $null }
            vsCodeExtensionInstallTested = $extensionInstall
            installRootPath = 'temporary path containing spaces'
            upgradeFixture = 'synthetic manifest with version 9.9.9-installer-test reusing the real archives; not a product release'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        results = $results
        limitations = @(
            'The package under test is a development-package with releaseEligible:false; this verifies installer mechanics, not a stable release gate.',
            'The upgrade/rollback check uses a synthetic manifest version (9.9.9-installer-test) that reuses the real archives; the server binary is identical across both versions, so version output does not change. The wrapper-selected executable path is used to prove current-version switching.',
            'The clean-install no-Node check runs the installed launcher with PATH reduced to System32/Windows and NODE_PATH emptied; it verifies CLI/doctor startup, not a full Unity worker/build/MCP session. MCP stdio is covered by separate evidence.',
            'The installer stages the UPM plugin zip and optional VSIX as payloads under payloads/<version>/ (VSIX auto-listed in the manifest for this run; explicit -VsCodeVsix is also supported). With -InstallVsCodeExtension it installs the VSIX into the VS Code profile through the VS Code CLI; this smoke used isolated extensions/user-data directories. It does not add a package to a Unity project.',
            'The installed VS Code extension is not activated in a live extension host here, and server rollback does not switch the extension version; uninstall removes the extension tracked by the install marker.',
            'Only Windows 11 x64 and PowerShell 7 were tested; the installer does not modify PATH automatically.'
        )
    }
    $reportDir = Split-Path -Parent $reportFullPath
    if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "Installer smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1; phase = 9; component = 'installer-smoke'; status = 'failed'
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = [string]$_.Exception.Message
    }
    try {
        $reportDir = Split-Path -Parent $reportFullPath
        if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
        $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch { }
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
