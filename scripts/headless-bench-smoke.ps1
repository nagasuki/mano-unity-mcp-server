param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\headless-bench-state'),
    [string]$Instance = 'headlessbench',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\headless-bench-smoke.json'),
    [int]$Rounds = 5,
    [int]$Samples = 10,
    [int]$Warmup = 1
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
$mockReport = $null
$workerReport = $null

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Invoke-CliJson {
    param([string[]]$Arguments)
    $raw = & $exePath @Arguments 2>$null
    $exitCode = $LASTEXITCODE
    $text = (($raw | ForEach-Object { [string]$_ }) -join "`n").Trim()
    $parsed = $null
    try { $parsed = $text | ConvertFrom-Json } catch { }
    return [pscustomobject]@{ ExitCode = $exitCode; Text = $text; Json = $parsed }
}
function Verify-BenchMode {
    param([object]$Mode, [string]$Prefix, [int]$ExpectedRounds, [int]$ExpectedSamples)
    Assert-True (-not [string]::IsNullOrWhiteSpace([string]$Mode.protocol)) "$Prefix protocol is named"
    $aggregate = $Mode.operation.aggregate
    $expected = $ExpectedRounds * $ExpectedSamples
    Assert-True ($Mode.operation.samplesPerRound -eq $ExpectedSamples) "$Prefix samplesPerRound matches"
    Assert-True (@($Mode.operation.rounds).Count -eq $ExpectedRounds) "$Prefix rounds count matches"
    Assert-True ($aggregate.samples -eq $expected) "$Prefix aggregate sample count is rounds*samples"
    Assert-True ($aggregate.errors -eq 0 -and $aggregate.errorRate -eq 0) "$Prefix has no errors"
    Assert-True ($aggregate.medianMs -gt 0 -and $aggregate.p95Ms -gt 0 -and $aggregate.p99Ms -gt 0) "$Prefix reports positive median/p95/p99 latency"
    Assert-True ($Mode.operation.warmupRounds -eq $Warmup) "$Prefix warm-up rounds match"
}
function Verify-WorkerOperation {
    param([object]$Operation, [string]$Name, [int]$ExpectedRounds, [int]$ExpectedSamples)
    $aggregate = $Operation.aggregate
    $expected = $ExpectedRounds * $ExpectedSamples
    Assert-True ($Operation.tool -eq $Name) "worker operation is $Name"
    Assert-True ($aggregate.samples -eq $expected) "worker $Name aggregate sample count is rounds*samples"
    Assert-True ($aggregate.errors -eq 0 -and $aggregate.errorRate -eq 0) "worker $Name has no errors"
    Assert-True (@($Operation.rounds).Count -eq $ExpectedRounds) "worker $Name rounds count matches"
    Assert-True ($aggregate.medianMs -gt 0 -and $aggregate.p95Ms -gt 0 -and $aggregate.p99Ms -gt 0) "worker $Name reports positive median/p95/p99 latency"
}

try {
    if (Test-Path -LiteralPath $stateRoot) { Remove-Item -LiteralPath $stateRoot -Recurse -Force }
    New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
    $registration = Invoke-CliJson @('project', 'add', '--path', $projectRoot, '--json')
    Assert-True ($registration.ExitCode -eq 0) 'project registered in the isolated catalog'

    $mock = Invoke-CliJson @('bench', '--rounds', "$Rounds", '--samples', "$Samples", '--warmup', "$Warmup", '--json')
    Assert-True ($mock.ExitCode -eq 0) "mock-only bench exited 0 (actual $($mock.ExitCode))"
    Assert-True ($null -ne $mock.Json) 'mock-only bench emitted JSON'
    $mockReport = $mock.Json
    Assert-True ($mockReport.kind -eq 'manou-bench' -and $mockReport.schemaVersion -eq 1) 'mock bench report has the expected kind/schema'
    Assert-True ($mockReport.debugBuild -eq $false) 'mock bench was run with a release build'
    Assert-True ($mockReport.config.rounds -eq $Rounds -and $mockReport.config.samplesPerRound -eq $Samples -and $mockReport.config.warmupRounds -eq $Warmup) 'mock bench config reflects rounds/samples/warmup'
    Assert-True (@($mockReport.mockBridge.modes).Count -eq 2) 'mock bench ran legacy and queue mock modes'
    Assert-True ($mockReport.worker.status -eq 'not-run') 'mock-only bench correctly reports worker not-run'
    $mockModes = @($mockReport.mockBridge.modes)
    Verify-BenchMode -Mode $mockModes[0] -Prefix 'mock legacy' -ExpectedRounds $Rounds -ExpectedSamples $Samples
    Verify-BenchMode -Mode $mockModes[1] -Prefix 'mock queue' -ExpectedRounds $Rounds -ExpectedSamples $Samples

    $workerStart = Invoke-CliJson @('worker', 'start', '--project', $projectName, '--mode', 'batch-gpu', '--policy', 'warm', '--json')
    Assert-True ($workerStart.ExitCode -eq 0) 'managed batch-gpu warm worker started'

    $workerBench = Invoke-CliJson @('bench', '--project', $projectName, '--rounds', "$Rounds", '--samples', "$Samples", '--warmup', "$Warmup", '--json')
    Assert-True ($workerBench.ExitCode -eq 0) "worker bench exited 0 (actual $($workerBench.ExitCode))"
    Assert-True ($null -ne $workerBench.Json) 'worker bench emitted JSON'
    $workerReport = $workerBench.Json
    Assert-True ($workerReport.kind -eq 'manou-bench' -and $workerReport.debugBuild -eq $false) 'worker bench report is a release manou-bench report'
    Assert-True ($workerReport.worker.project -eq $projectName) 'worker bench identifies the project'
    Assert-True ($workerReport.worker.configuration.queuePollIntervalMs -gt 0) 'worker bench reports the queue poll interval used'
    Assert-True ($workerReport.worker.operations.unity_editor_state -and $workerReport.worker.operations.unity_scene_info) 'worker bench measured both read operations'
    Assert-True (
        ($workerReport.worker.worker.before.state -in @('READY', 'BUSY')) -and
        ($workerReport.worker.worker.after.state -in @('READY', 'BUSY')) -and
        $workerReport.worker.worker.before.mode -eq 'batch-gpu' -and
        $workerReport.worker.worker.after.mode -eq 'batch-gpu'
    ) 'worker was active (READY/BUSY) in batch-gpu mode before and after measurement'
    Assert-True ($workerReport.worker.worker.before.processCount -gt 0 -and $workerReport.worker.worker.before.totalRssBytes -gt 0) 'worker process tree memory is reported'
    Verify-WorkerOperation -Operation $workerReport.worker.operations.unity_editor_state -Name 'unity_editor_state' -ExpectedRounds $Rounds -ExpectedSamples $Samples
    Verify-WorkerOperation -Operation $workerReport.worker.operations.unity_scene_info -Name 'unity_scene_info' -ExpectedRounds $Rounds -ExpectedSamples $Samples

    $environment = [ordered]@{
        os = 'Windows 11 x64'
        unity = '6000.6.0f1'
        workerMode = 'managed batch-gpu, warm policy, prestarted'
        frontend = 'manou bench (Rust CLI, release build)'
        nodeRequired = $false
    }
    $report = [ordered]@{
        schemaVersion = 1
        phase = 10
        component = 'bench-smoke'
        status = 'pass'
        environment = $environment
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        configuration = [ordered]@{ rounds = $Rounds; samplesPerRound = $Samples; warmupRounds = $Warmup }
        mockBench = $mockReport
        workerBench = $workerReport
        knownLimitations = @(
            'This is an initial native benchmark harness. It covers Rust Runtime + in-process MockBridge (legacy and 5ms-poll queue protocols) and two warmed read-only managed-worker operations.',
            'Not covered yet: original Node oracle baseline, normal GUI editor mode, batch-cpu worker mode, stopped-worker startup distribution (acquireMs is a single observation), GPU/private-byte metrics, 1080p capture latency, 50-capture memory-growth checks, multiplayer and build/test benchmarks.',
            'Mock queue mode uses a 5ms poll interval; real-worker mode used the ambient 150ms queue poll interval. Results are not directly comparable across those configurations.',
            'Mock and worker latencies are Rust Runtime call_tool measurements (excluding CLI process startup), with warm-up calls excluded; each round reports 10 sequential calls.'
        )
    }
    $reportPath = [System.IO.Path]::GetFullPath($ReportPath)
    New-Item -ItemType Directory -Path (Split-Path $reportPath -Parent) -Force | Out-Null
    $report | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    Write-Host "Bench smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1
        phase = 10
        component = 'bench-smoke'
        status = 'failed'
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = [string]$_.Exception.Message
        mockBench = $mockReport
        workerBench = $workerReport
    }
    try {
        $reportPath = [System.IO.Path]::GetFullPath($ReportPath)
        New-Item -ItemType Directory -Path (Split-Path $reportPath -Parent) -Force | Out-Null
        $report | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    } catch { }
}
finally {
    & $exePath daemon stop --discard-unsaved --json 2>$null | Out-Null
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
