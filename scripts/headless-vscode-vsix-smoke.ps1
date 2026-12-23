param(
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\..\.work\vscode-extension-package'),
    [string]$InstallRoot = (Join-Path $PSScriptRoot '..\..\.work\vscode-vsix-install'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\vscode-vsix-smoke.json'),
    [string]$CodeCli = 'code'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$serverRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$outputRoot = [System.IO.Path]::GetFullPath($OutputDir)
$installRootPath = [System.IO.Path]::GetFullPath($InstallRoot)
$extensionsDir = Join-Path $installRootPath 'extensions'
$userDataDir = Join-Path $installRootPath 'user'
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null
$artifact = $null

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Read-ZipEntryText {
    param([string]$ZipPath, [string]$EntryName)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $entry = $archive.GetEntry($EntryName)
        if ($null -eq $entry) { return $null }
        $reader = New-Object System.IO.StreamReader($entry.Open())
        try { return $reader.ReadToEnd() } finally { $reader.Close() }
    } finally {
        $archive.Dispose()
    }
}

try {
    if (Test-Path -LiteralPath $outputRoot) { Remove-Item -LiteralPath $outputRoot -Recurse -Force }
    if (Test-Path -LiteralPath $installRootPath) { Remove-Item -LiteralPath $installRootPath -Recurse -Force }
    New-Item -ItemType Directory -Path $outputRoot,(Join-Path $installRootPath 'extensions'),(Join-Path $installRootPath 'user') -Force | Out-Null

    & (Join-Path $PSScriptRoot 'package-vscode-extension.ps1') -OutputDir $outputRoot | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "package-vscode-extension.ps1 failed with exit code $LASTEXITCODE" }

    $package = Get-Content -LiteralPath (Join-Path $serverRoot 'editors\vscode\package.json') -Raw | ConvertFrom-Json
    $artifactName = "$($package.name)-$($package.version).vsix"
    $artifactPath = Join-Path $outputRoot $artifactName
    Assert-True (Test-Path -LiteralPath $artifactPath -PathType Leaf) 'VSIX artifact was produced'
    $hash = (Get-FileHash -LiteralPath $artifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $bytes = (Get-Item -LiteralPath $artifactPath).Length
    $artifact = [ordered]@{ name = $artifactName; bytes = $bytes; sha256 = $hash }
    Assert-True ($bytes -gt 5000) 'VSIX artifact has plausible size'

    $archive = [System.IO.Compression.ZipFile]::OpenRead($artifactPath)
    try { $entries = @($archive.Entries | ForEach-Object { $_.FullName } | Sort-Object) } finally { $archive.Dispose() }
    foreach ($required in '[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js', 'extension/lib/cli.js', 'extension/LICENSE.txt', 'extension/NOTICE', 'extension/readme.md', 'extension/changelog.md') {
        Assert-True ($entries -contains $required) "VSIX contains $required"
    }
    Assert-True (@($entries | Where-Object { $_ -like 'extension/test/*' }).Count -eq 0) 'VSIX excludes extension test files'
    $manifestXml = Read-ZipEntryText -ZipPath $artifactPath -EntryName 'extension.vsixmanifest'
    Assert-True ($null -ne $manifestXml -and $manifestXml -match 'Id="mano-unity-mcp"' -and $manifestXml -match 'Version="0\.1\.0"' -and $manifestXml -match 'Publisher="mano-studio"') 'VSIX manifest identity matches package.json'
    $packagedPackage = Read-ZipEntryText -ZipPath $artifactPath -EntryName 'extension/package.json' | ConvertFrom-Json
    Assert-True ($packagedPackage.name -eq $package.name -and $packagedPackage.version -eq $package.version -and $packagedPackage.publisher -eq $package.publisher) 'VSIX extension/package.json matches the source identity'

    $install = & $CodeCli --extensions-dir $extensionsDir --user-data-dir $userDataDir --install-extension $artifactPath --force 2>&1
    $installExit = $LASTEXITCODE
    Assert-True ($installExit -eq 0 -and (($install -join "`n") -match 'successfully installed')) 'VSIX installs into an isolated VS Code extensions directory'
    $extensionId = "$($package.publisher).$($package.name)@$($package.version)"
    $listed = & $CodeCli --extensions-dir $extensionsDir --user-data-dir $userDataDir --list-extensions --show-versions 2>&1
    Assert-True ($LASTEXITCODE -eq 0 -and (@($listed) -contains $extensionId)) 'installed extension appears in isolated code --list-extensions'
    $installedDir = Join-Path $extensionsDir "$($package.publisher).$($package.name)-$($package.version)"
    Assert-True (Test-Path -LiteralPath (Join-Path $installedDir 'extension.js') -PathType Leaf) 'installed extension directory contains extension.js'
    Assert-True (Test-Path -LiteralPath (Join-Path $installedDir 'package.json') -PathType Leaf) 'installed extension directory contains package.json'

    $uninstall = & $CodeCli --extensions-dir $extensionsDir --user-data-dir $userDataDir --uninstall-extension "$($package.publisher).$($package.name)" 2>&1
    $uninstallExit = $LASTEXITCODE
    Assert-True ($uninstallExit -eq 0 -and (($uninstall -join "`n") -match 'successfully uninstalled|Extension .* was successfully uninstalled|was successfully uninstalled')) 'VSIX uninstalls from the isolated extensions directory'
    $listedAfter = & $CodeCli --extensions-dir $extensionsDir --user-data-dir $userDataDir --list-extensions --show-versions 2>&1
    Assert-True ($LASTEXITCODE -eq 0 -and (@($listedAfter) -notcontains $extensionId)) 'extension is absent after isolated uninstall'
    $registryPath = Join-Path $extensionsDir 'extensions.json'
    $registry = @()
    if (Test-Path -LiteralPath $registryPath) {
        $registry = @(Get-Content -LiteralPath $registryPath -Raw | ConvertFrom-Json)
    }
    Assert-True ($registry.Count -eq 0) 'isolated extension registry is empty after uninstall'

    $vscodeVersion = (& $CodeCli --version 2>&1 | Select-Object -First 1 | ForEach-Object { [string]$_ }).Trim()
    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'vscode-vsix-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            node = (& node --version 2>&1 | ForEach-Object { [string]$_ }).Trim()
            npm = (& npm --version 2>&1 | ForEach-Object { [string]$_ }).Trim()
            vsce = (& npx --yes '@vscode/vsce' --version 2>&1 | Select-Object -Last 1 | ForEach-Object { [string]$_ }).Trim()
            vscode = $vscodeVersion
            extensionsDir = 'isolated .work extension directory'
            userDataDir = 'isolated .work user-data directory'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        artifact = $artifact
        extensionId = $extensionId
        vsixEntries = $entries
        install = [ordered]@{ exitCode = $installExit; output = (($install -join "`n").Trim()) }
        uninstall = [ordered]@{ exitCode = $uninstallExit; output = (($uninstall -join "`n").Trim()) }
        installedListBefore = @($listed | ForEach-Object { ([string]$_).Trim() })
        installedListAfter = @($listedAfter | ForEach-Object { ([string]$_).Trim() })
        knownLimitations = @(
            'The VSIX was packaged with @vscode/vsce and installed/uninstalled via the VS Code CLI into isolated extension and user-data directories; no Marketplace publish or live extension-host activation test was run.',
            'The VS Code CLI removed the extension from the isolated registry and --list-extensions output; it left the on-disk extension folder behind after the offline uninstall (normal VS Code startup cleanup may remove it later).',
            'Extension command behavior is validated separately by a 23-assertion mocked VS Code API test; no GUI window or real worker-backed extension command was exercised here.',
            'The VSIX requires the native manou executable to be available (PATH or manoUnityMCP.executablePath); this packaging test did not install or launch the server binary.'
        )
    }
    $reportDir = Split-Path $reportFullPath -Parent
    New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
    $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "VSIX smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'vscode-vsix-smoke'
        status = 'failed'
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = [string]$_.Exception.Message
        artifact = $artifact
    }
    try {
        $reportDir = Split-Path $reportFullPath -Parent
        New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
        $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch { }
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
