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
function Get-ToolJson {
    param([string]$Text)
    $outer = Get-JsonLine $Text
    if ($null -eq $outer) { return $null }
    if ($outer.PSObject.Properties.Name -contains 'content') {
        $innerText = (@($outer.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { [string]$_.text }) -join "`n").Trim()
        if ($innerText) {
            try {
                $inner = $innerText | ConvertFrom-Json
                if ($inner.PSObject.Properties.Name -contains 'data' -and $null -ne $inner.data) { return $inner.data }
                return $inner
            } catch { }
        }
    }
    return $outer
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

    $variantRoot = Join-Path $stateRoot 'build-variants'
    $devExe = Join-Path $variantRoot 'dev\ManoDevPlayer.exe'
    $debugExe = Join-Path $variantRoot 'debug\ManoDebugPlayer.exe'
    $devWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $devBuild = Invoke-Cli @('build', '--project', $projectName, '--platform', 'windows', '--scene', $Scene, '--development', '--output', $devExe, '--json')
    $devWatch.Stop()
    $devJson = Get-JsonLine $devBuild.Text
    Assert-True ($devBuild.ExitCode -eq 0 -and $null -ne $devJson) 'development variant build exits 0 with JSON'
    Assert-True ($devJson.success -eq $true -and $devJson.result -eq 'Succeeded' -and [int]$devJson.totalErrors -eq 0) 'development variant succeeds with zero errors'
    Assert-True ($devJson.developmentBuild -eq $true) 'development build reports developmentBuild true'
    Assert-True ($devJson.managedCodeVariant -eq 'Checked') 'development build reports the Checked managed-code variant'
    Assert-True ($devJson.outputPath -eq $devExe.Replace('\', '/')) 'development build reports the explicit output path'
    Assert-True (Test-Path -LiteralPath $devExe -PathType Leaf) 'development build executable exists at the explicit path'
    $devData = Join-Path (Split-Path $devExe -Parent) 'ManoDevPlayer_Data'
    Assert-True (Test-Path -LiteralPath $devData -PathType Container) 'development build Data folder exists'

    $debugWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $debugBuild = Invoke-Cli @('build', '--project', $projectName, '--platform', 'windows', '--scene', $Scene, '--managed-code-variant', 'Debug', '--output', $debugExe, '--json')
    $debugWatch.Stop()
    $debugJson = Get-JsonLine $debugBuild.Text
    Assert-True ($debugBuild.ExitCode -eq 0 -and $null -ne $debugJson) 'Debug managed-code variant build exits 0 with JSON'
    Assert-True ($debugJson.success -eq $true -and $debugJson.result -eq 'Succeeded' -and [int]$debugJson.totalErrors -eq 0) 'Debug managed-code variant succeeds with zero errors'
    Assert-True ($debugJson.developmentBuild -eq $false -and $debugJson.managedCodeVariant -eq 'Debug') 'Debug variant reports developmentBuild false and managedCodeVariant Debug'
    Assert-True ($debugJson.outputPath -eq $debugExe.Replace('\', '/')) 'Debug variant reports the explicit output path'
    Assert-True (Test-Path -LiteralPath $debugExe -PathType Leaf) 'Debug variant executable exists at the explicit path'
    $debugData = Join-Path (Split-Path $debugExe -Parent) 'ManoDebugPlayer_Data'
    Assert-True (Test-Path -LiteralPath $debugData -PathType Container) 'Debug variant Data folder exists'

    $failureExe = Join-Path $variantRoot 'failure\ManoFailPlayer.exe'
    $failureWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $failBuild = Invoke-Cli @('build', '--project', $projectName, '--platform', 'windows', '--scene', 'Assets/DoesNotExist_ManoFailedBuild.unity', '--output', $failureExe, '--json')
    $failureWatch.Stop()
    $failOuter = Get-JsonLine $failBuild.Text
    $failJson = Get-ToolJson $failBuild.Text
    Assert-True ($failBuild.ExitCode -ne 0 -and $failOuter.isError -eq $true) 'missing-scene build fails with nonzero exit and structured error envelope'
    Assert-True ($null -ne $failJson -and $failJson.success -eq $false -and $failJson.result -eq 'Failed') 'missing-scene build reports result Failed'
    Assert-True ([int]$failJson.totalErrors -ge 1) 'missing-scene build reports at least one build error'
    Assert-True ([int]$failJson.totalSize -eq 0 -and -not (Test-Path -LiteralPath $failureExe)) 'failed build writes no player executable'
    $healthAfterFailure = Invoke-Cli @('call', 'unity_editor_state', '--project', $projectName, '--args', '{}', '--json')
    $healthAfterFailureJson = Get-ToolJson $healthAfterFailure.Text
    Assert-True ($healthAfterFailure.ExitCode -eq 0 -and $healthAfterFailureJson.isPlaying -eq $false -and $healthAfterFailureJson.unityVersion -eq '6000.6.0f1') 'managed worker still answers editor_state after the failed build'
    $statusAfterFailure = Invoke-Cli @('worker', 'status', '--project', $projectName, '--json')
    $statusAfterFailureJson = Get-JsonLine $statusAfterFailure.Text
    Assert-True ($statusAfterFailure.ExitCode -eq 0 -and $statusAfterFailureJson.worker.state -eq 'READY') 'managed worker remains READY after the failed build'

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
        variants = [ordered]@{
            development = [ordered]@{
                developmentBuild = $devJson.developmentBuild
                managedCodeVariant = $devJson.managedCodeVariant
                outputRelative = "build-variants/dev/ManoDevPlayer.exe (under isolated state)"
                executableExists = (Test-Path -LiteralPath $devExe -PathType Leaf)
                dataFolderPresent = (Test-Path -LiteralPath $devData -PathType Container)
                elapsedSeconds = [math]::Round($devWatch.Elapsed.TotalSeconds, 2)
            }
            debugManagedCode = [ordered]@{
                developmentBuild = $debugJson.developmentBuild
                managedCodeVariant = $debugJson.managedCodeVariant
                outputRelative = "build-variants/debug/ManoDebugPlayer.exe (under isolated state)"
                executableExists = (Test-Path -LiteralPath $debugExe -PathType Leaf)
                dataFolderPresent = (Test-Path -LiteralPath $debugData -PathType Container)
                elapsedSeconds = [math]::Round($debugWatch.Elapsed.TotalSeconds, 2)
            }
        }
        failurePath = [ordered]@{
            scenario = 'explicit missing scene Assets/DoesNotExist_ManoFailedBuild.unity'
            cliExit = $failBuild.ExitCode
            outerIsError = $failOuter.isError
            result = $failJson.result
            totalErrors = [int]$failJson.totalErrors
            totalSize = [int]$failJson.totalSize
            outputRelative = 'build-variants/failure/ManoFailPlayer.exe (not created)'
            executableExists = (Test-Path -LiteralPath $failureExe -PathType Leaf)
            workerStateAfterFailure = $statusAfterFailureJson.worker.state
            editorStateAfterFailure = [ordered]@{ isPlaying = $healthAfterFailureJson.isPlaying; unityVersion = $healthAfterFailureJson.unityVersion }
            elapsedSeconds = [math]::Round($failureWatch.Elapsed.TotalSeconds, 2)
        }
        doctorCliBuild = $doctorJson.capabilities.cliBuild
        knownLimitations = @(
            'This smoke exercised Windows StandaloneWindows64 Release, Development and Debug-managed-code-variant builds with an explicit scene. Release used the built-in default output path; Development and Debug used explicit --output paths. A missing-scene build failure returned Failed with errors, wrote no executable, and left the worker healthy/READY. macOS/Linux/Android/iOS/WebGL targets, forced abort/timeout or cancellation during a build, other managed-code variants (Instrumented/Release with development), build caching and built-player runtime execution for these new variants remain unverified.',
            'The worker was auto-started by the build CLI on a cold isolated supervisor state; later variant builds and the failure path reused it. No built player was launched by this smoke.'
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
