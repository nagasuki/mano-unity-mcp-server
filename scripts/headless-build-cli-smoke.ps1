param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$Scene = 'Assets/ManoMcpHeadlessScene.unity',
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\headless-build-cli-state'),
    [string]$Instance = 'headlessbuildcli',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\headless-build-cli-smoke.json')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$projectName = [System.IO.Path]::GetFileName($projectRoot)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$exePath = [System.IO.Path]::GetFullPath($Exe)

$env:MANO_SUPERVISOR_DIR = $stateRoot
$env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
$env:MANO_SUPERVISOR_INSTANCE = $Instance
$env:MANO_IDLE_CHECK_MS = '1000'
$env:MANO_WORKER_IDLE_MS = '180000'

$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Invoke-Cli {
    param([string[]]$Arguments)
    $raw = & $exePath @Arguments 2>&1
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Text = (($raw | ForEach-Object { [string]$_ }) -join "`n").Trim() }
}
function Get-JsonLine {
    param([string]$Text)
    $lines = @($Text -split "`n")
    for ($index = $lines.Count - 1; $index -ge 0; $index--) {
        $trimmed = $lines[$index].Trim()
        if ($trimmed.StartsWith('{')) {
            try { return $trimmed | ConvertFrom-Json } catch { }
        }
    }
    return $null
}

try {
    if (Test-Path -LiteralPath $stateRoot) { Remove-Item -LiteralPath $stateRoot -Recurse -Force }
    New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
    $registration = Invoke-Cli @('project', 'add', '--path', $projectRoot, '--json')
    Assert-True ($registration.ExitCode -eq 0) 'project registered in the isolated catalog'

    $invalidPlatform = Invoke-Cli @('build', '--project', $projectName, '--platform', 'nonsense', '--json')
    Assert-True ($invalidPlatform.ExitCode -eq 2) 'invalid platform is rejected as invalid input (exit 2)'
    $invalidVariant = Invoke-Cli @('build', '--project', $projectName, '--platform', 'windows', '--managed-code-variant', 'Nope', '--json')
    Assert-True ($invalidVariant.ExitCode -eq 2) 'invalid managed-code variant is rejected as invalid input (exit 2)'

    $doctor = Invoke-Cli @('doctor', '--json')
    $doctorJson = $doctor.Text | ConvertFrom-Json
    Assert-True ($doctor.ExitCode -eq 0 -and $doctorJson.capabilities.cliBuild -eq $true) 'doctor reports the build CLI capability'

    $defaultOutputDir = Join-Path (Join-Path (Split-Path $projectRoot -Parent) 'ManoBuilds') "$projectName\StandaloneWindows64"
    $expectedExe = Join-Path $defaultOutputDir "$projectName.exe"
    if (Test-Path -LiteralPath $defaultOutputDir) { Remove-Item -LiteralPath $defaultOutputDir -Recurse -Force }

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $build = Invoke-Cli @('build', '--project', $projectName, '--platform', 'windows', '--scene', $Scene, '--json')
    $stopwatch.Stop()
    Set-Content -LiteralPath ([System.IO.Path]::GetFullPath($ReportPath) + '.build-output.txt') -Value $build.Text -Encoding UTF8
    $buildJson = Get-JsonLine $build.Text
    Assert-True ($build.ExitCode -eq 0) "manou build exited 0 (actual $($build.ExitCode))"
    Assert-True ($null -ne $buildJson) 'manou build emitted a JSON payload'
    Assert-True ($buildJson.success -eq $true -and $buildJson.result -eq 'Succeeded') 'manou build reported success/result Succeeded'
    Assert-True ($buildJson.platform -eq 'StandaloneWindows64') 'manou build reported the StandaloneWindows64 target'
    Assert-True ([int]$buildJson.totalErrors -eq 0) 'manou build reported zero errors'
    Assert-True ($buildJson.managedCodeVariant -eq 'Release') 'manou build reported the Release managed-code variant'
    Assert-True ($buildJson.outputPath -eq ($expectedExe.Replace('\', '/'))) 'manou build returned the default sibling ManoBuilds output path'
    Assert-True (Test-Path -LiteralPath $expectedExe -PathType Leaf) 'the default-location built executable exists'
    $dataFolder = Join-Path $defaultOutputDir "${projectName}_Data"
    Assert-True (Test-Path -LiteralPath $dataFolder -PathType Container) 'the built player Data folder exists'
    Assert-True ((Get-Item -LiteralPath $expectedExe).Length -gt 100000) 'the built executable has a plausible non-trivial size'

    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'cli-build-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            unity = '6000.6.0f1'
            mode = 'batch-gpu managed worker started by the build CLI'
            frontend = 'manou build (Rust CLI)'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        build = [ordered]@{
            platform = $buildJson.platform
            result = $buildJson.result
            totalErrors = [int]$buildJson.totalErrors
            managedCodeVariant = $buildJson.managedCodeVariant
            outputRelative = "ManoBuilds/$projectName/StandaloneWindows64/$projectName.exe (sibling of project)"
            executableBytes = (Get-Item -LiteralPath $expectedExe).Length
            dataFolderPresent = (Test-Path -LiteralPath $dataFolder -PathType Container)
            elapsedSeconds = [math]::Round($stopwatch.Elapsed.TotalSeconds, 2)
            coldWorkerAutoStarted = $true
        }
        invalidInputs = [ordered]@{
            platformExit = $invalidPlatform.ExitCode
            managedCodeVariantExit = $invalidVariant.ExitCode
        }
        doctorCliBuild = $doctorJson.capabilities.cliBuild
        knownLimitations = @(
            'This smoke exercised a Windows StandaloneWindows64 Release build with an explicit scene and the built-in default output path; macOS/Linux/Android/iOS/WebGL targets, explicit --output paths, Development builds, custom managed-code variants, build failures/aborts and build caching remain unverified.',
            'The worker was auto-started by the build CLI on a cold isolated supervisor state; no existing worker was pre-started in this smoke.'
        )
    }
    $reportDir = Split-Path ([System.IO.Path]::GetFullPath($ReportPath)) -Parent
    New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Host "Build CLI smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'cli-build-smoke'
        status = 'failed'
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = [string]$_.Exception.Message
    }
    try {
        $reportDir = Split-Path ([System.IO.Path]::GetFullPath($ReportPath)) -Parent
        New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
        $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    } catch { }
}
finally {
    & $exePath daemon stop --discard-unsaved --json 2>$null | Out-Null
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
