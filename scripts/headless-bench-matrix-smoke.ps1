param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$WorkRoot = (Join-Path $PSScriptRoot '..\..\.work\bench-matrix'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\bench-matrix-smoke.json'),
    [int]$CaptureCount = 50,
    [int]$WarmupCaptures = 2,
    [int]$ReadSamples = 50
)
$ErrorActionPreference = 'Stop'
$exePath = [System.IO.Path]::GetFullPath($Exe)
$fixturePath = [System.IO.Path]::GetFullPath($ProjectPath)
$workRootPath = [System.IO.Path]::GetFullPath($WorkRoot)
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$projectName = [System.IO.Path]::GetFileName($fixturePath.TrimEnd('\'))
$stateRoot = Join-Path $workRootPath 'state'
$captureGpuDir = Join-Path $workRootPath 'captures-gpu'
$captureCpuDir = Join-Path $workRootPath 'captures-cpu'
$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null
$runId = (Get-Date -Format 'yyyyMMdd-HHmmss')

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}
function Invoke-Cli {
    param([string[]]$Arguments)
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $output = & $exePath @Arguments 2>$null
    $exitCode = $LASTEXITCODE
    $watch.Stop()
    $text = (($output | ForEach-Object { [string]$_ }) -join "`n").Trim()
    return [pscustomobject]@{ ExitCode = $exitCode; ElapsedMs = $watch.Elapsed.TotalMilliseconds; Text = $text }
}
function Invoke-JsonCalls {
    param([string[]]$Arguments, [string]$Label)
    $result = Invoke-Cli $Arguments
    if ($result.ExitCode -ne 0) { throw "$Label failed (exit $($result.ExitCode)): $($result.Text)" }
    return ($result.Text | ConvertFrom-Json)
}
function Get-WorkerState {
    param([string]$Mode)
    $result = Invoke-JsonCalls -Arguments @('worker', 'status', '--project', $projectName, '--json') -Label 'worker status'
    return $result.worker
}
function Get-MemorySnapshot {
    param([string]$PidValue, [string]$Label)
    $process = Get-Process -Id ([int]$PidValue) -ErrorAction SilentlyContinue
    if ($null -eq $process) { return [ordered]@{ available = $false; label = $Label } }
    return [ordered]@{
        available = $true
        label = $Label
        privateMiB = [math]::Round($process.PrivateMemorySize64 / 1MB, 2)
        workingSetMiB = [math]::Round($process.WorkingSet64 / 1MB, 2)
        virtualMiB = [math]::Round($process.VirtualMemorySize64 / 1MB, 2)
    }
}
function Get-DaemonMemory {
    $status = Invoke-JsonCalls -Arguments @('daemon', 'status', '--json') -Label 'daemon status'
    if ($status.running -eq $false -or $null -eq $status.pid) { return [ordered]@{ running = $false; pid = $null } }
    $memory = Get-MemorySnapshot -PidValue ([string]$status.pid) -Label 'daemon'
    return [ordered]@{ running = $true; pid = [int]$status.pid; memory = $memory }
}
function Get-WorkerMemory {
    param([string]$Mode)
    $worker = Get-WorkerState -Mode $Mode
    $processes = @($worker.processTree.processes)
    $rss = 0.0
    $private = 0.0
    $missing = 0
    foreach ($entry in $processes) {
        $rss += [double]$entry.rssBytes
        $process = Get-Process -Id ([int]$entry.pid) -ErrorAction SilentlyContinue
        if ($null -eq $process) { $missing += 1; continue }
        $private += [double]$process.PrivateMemorySize64
    }
    return [ordered]@{
        mode = $Mode
        state = $worker.state
        processCount = [int]$worker.processTree.processCount
        supervisorRssMiB = [math]::Round($rss / 1MB, 2)
        processTreePrivateMiB = [math]::Round($private / 1MB, 2)
        missingPrivateSamples = $missing
        activeLeases = [int]$worker.activeLeases
    }
}
function Get-Percentile {
    param([double[]]$SortedValues, [double]$Percentile)
    if ($SortedValues.Count -eq 0) { return $null }
    $rank = [math]::Ceiling(($Percentile / 100.0) * $SortedValues.Count)
    $index = [math]::Max(0, [math]::Min($SortedValues.Count - 1, $rank - 1))
    return $SortedValues[$index]
}
function Get-Stats {
    param([double[]]$Values, [int]$ErrorCount, [string]$Unit = 'ms')
    $sorted = @($Values | Sort-Object)
    $count = $sorted.Count
    if ($count -eq 0) { return [ordered]@{ n = 0; errors = $ErrorCount; unit = $Unit } }
    $median = Get-Percentile -SortedValues $sorted -Percentile 50
    $p95 = Get-Percentile -SortedValues $sorted -Percentile 95
    $p99 = Get-Percentile -SortedValues $sorted -Percentile 99
    $mean = ($sorted | Measure-Object -Average).Average
    $variance = 0.0
    if ($count -gt 1) {
        foreach ($value in $sorted) { $variance += [math]::Pow($value - $mean, 2) }
        $variance = $variance / ($count - 1)
    }
    return [ordered]@{
        n = $count
        errors = $ErrorCount
        unit = $Unit
        median = [math]::Round($median, 3)
        p95 = [math]::Round($p95, 3)
        p99 = [math]::Round($p99, 3)
        mean = [math]::Round($mean, 3)
        variance = [math]::Round($variance, 3)
        min = [math]::Round($sorted[0], 3)
        max = [math]::Round($sorted[$count - 1], 3)
    }
}
function Measure-ToolLatency {
    param([string]$ToolName, [int]$Samples)
    $times = [System.Collections.Generic.List[double]]::new()
    $errors = 0
    for ($i = 0; $i -lt $Samples; $i++) {
        $result = Invoke-Cli @('call', $ToolName, '--project', $projectName, '--json', '--args', '{}')
        if ($result.ExitCode -ne 0) { $errors += 1; continue }
        $times.Add($result.ElapsedMs)
    }
    return [ordered]@{ tool = $ToolName; endpoint = 'CLI process invocation including IPC, worker lease and Unity bridge'; stats = Get-Stats -Values $times.ToArray() -ErrorCount $errors }
}
function Get-PngInfo {
    param([string]$Path)
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $header = New-Object byte[] 24
        $read = $stream.Read($header, 0, 24)
        if ($read -lt 24) { return $null }
        if (($header[0] -ne 0x89) -or ($header[1] -ne 0x50) -or ($header[2] -ne 0x4e) -or ($header[3] -ne 0x47)) { return $null }
        $width = [System.Net.IPAddress]::NetworkToHostOrder([System.BitConverter]::ToInt32($header, 16))
        $height = [System.Net.IPAddress]::NetworkToHostOrder([System.BitConverter]::ToInt32($header, 20))
        return [ordered]@{ width = $width; height = $height }
    } finally {
        $stream.Dispose()
    }
}

$oldEnv = @{}
foreach ($name in 'MANO_SUPERVISOR_DIR', 'MANO_PROJECTS_FILE', 'MANO_SUPERVISOR_INSTANCE', 'MANO_IDLE_CHECK_MS', 'MANO_WORKER_IDLE_MS', 'MANO_WORKER_STARTUP_TIMEOUT_MS', 'UNITY_BRIDGE_TIMEOUT') {
    $oldEnv[$name] = [Environment]::GetEnvironmentVariable($name)
}
$envConfigured = $false
try {
    if (Test-Path -LiteralPath $workRootPath) { Remove-Item -LiteralPath $workRootPath -Recurse -Force }
    New-Item -ItemType Directory -Path $workRootPath -Force | Out-Null
    $env:MANO_SUPERVISOR_DIR = $stateRoot
    $env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
    $env:MANO_SUPERVISOR_INSTANCE = 'benchmatrix'
    $env:MANO_IDLE_CHECK_MS = '1000'
    $env:MANO_WORKER_IDLE_MS = '1800000'
    $env:MANO_WORKER_STARTUP_TIMEOUT_MS = '900000'
    $env:UNITY_BRIDGE_TIMEOUT = '600000'
    $envConfigured = $true
    try { Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json') | Out-Null } catch { }
    Start-Sleep -Milliseconds 500
    Invoke-JsonCalls -Arguments @('project', 'add', '--path', $fixturePath, '--json') -Label 'project add' | Out-Null
    try { Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json') | Out-Null } catch { }
    Start-Sleep -Milliseconds 500

    $daemonStart = Invoke-Cli @('daemon', 'start', '--json')
    Assert-True ($daemonStart.ExitCode -eq 0) 'idle supervisor daemon starts'
    $daemonStatus = Invoke-JsonCalls -Arguments @('daemon', 'status', '--json') -Label 'daemon status'
    $idleDaemon = Get-DaemonMemory
    Assert-True ($idleDaemon.running -eq $true -and $idleDaemon.memory.available -eq $true) 'idle daemon process memory is measurable'
    $daemonPid = $idleDaemon.pid
    Write-Host 'Started idle daemon; starting batch-gpu worker...'

    $gpuStart = Invoke-Cli @('worker', 'start', '--project', $projectName, '--mode', 'batch-gpu', '--policy', 'warm', '--json')
    Assert-True ($gpuStart.ExitCode -eq 0) 'batch-gpu worker starts from stopped state'
    $gpuStartJson = $gpuStart.Text | ConvertFrom-Json
    Assert-True ($gpuStartJson.worker.state -eq 'READY') 'batch-gpu worker reaches READY'
    $gpuReadyMemory = Get-WorkerMemory -Mode 'batch-gpu'

    $setupCode = @'
var cam = new GameObject("ManoBenchCamera");
cam.tag = "MainCamera";
var camera = cam.AddComponent<Camera>();
cam.transform.position = new Vector3(3, 2, -5);
cam.transform.LookAt(Vector3.zero);
var sun = new GameObject("ManoBenchSun");
var light = sun.AddComponent<Light>();
light.type = LightType.Directional;
light.intensity = 1.2f;
sun.transform.rotation = Quaternion.Euler(45, -30, 0);
var cube = GameObject.CreatePrimitive(PrimitiveType.Cube);
cube.name = "ManoBenchCube";
cube.transform.position = new Vector3(0, 0.5f, 0);
var floor = GameObject.CreatePrimitive(PrimitiveType.Plane);
floor.name = "ManoBenchFloor";
floor.transform.position = Vector3.zero;
return "benchmark scene objects created";
'@
    $setupArgs = @{ code = $setupCode } | ConvertTo-Json -Compress -Depth 6
    $setup = Invoke-Cli @('call', 'unity_scene_new', '--project', $projectName, '--json', '--args', '{"discardUnsavedChanges":true}')
    Assert-True ($setup.ExitCode -eq 0) 'epoch scene is created'
    $setup = Invoke-Cli @('call', 'unity_execute_code', '--project', $projectName, '--json', '--args', $setupArgs)
    Assert-True ($setup.ExitCode -eq 0) 'benchmark scene camera/lights/geometry are created through Unity API'
    $scenePath = "Assets/ManoBenchScene-$runId.unity"
    $saveArgs = @{ path = $scenePath; overwrite = $true } | ConvertTo-Json -Compress
    $save = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--json', '--args', $saveArgs)
    Assert-True ($save.ExitCode -eq 0) 'benchmark scene is saved'
    $gpuReadyMemory = Get-WorkerMemory -Mode 'batch-gpu'

    $gpuEditorReads = Measure-ToolLatency -ToolName 'unity_editor_state' -Samples $ReadSamples
    Assert-True ($gpuEditorReads.stats.errors -eq 0 -and $gpuEditorReads.stats.n -eq $ReadSamples) 'batch-gpu editor_state reads succeed'
    $gpuSceneReads = Measure-ToolLatency -ToolName 'unity_scene_info' -Samples $ReadSamples
    Assert-True ($gpuSceneReads.stats.errors -eq 0 -and $gpuSceneReads.stats.n -eq $ReadSamples) 'batch-gpu scene_info reads succeed'

    New-Item -ItemType Directory -Path $captureGpuDir -Force | Out-Null
    for ($i = 0; $i -lt $WarmupCaptures; $i++) {
        $warm = Invoke-Cli @('preview', 'scene', '--project', $projectName, '--size', '1080p', '--out', $captureGpuDir, '--json')
        Assert-True ($warm.ExitCode -eq 0) "batch-gpu warm-up capture $($i + 1) succeeds"
    }
    $gpuBeforeCaptures = Get-WorkerMemory -Mode 'batch-gpu'
    $captureTimes = [System.Collections.Generic.List[double]]::new()
    $captureErrors = 0
    $memorySamples = [ordered]@{ before = $gpuBeforeCaptures }
    for ($i = 1; $i -le $CaptureCount; $i++) {
        $capture = Invoke-Cli @('preview', 'scene', '--project', $projectName, '--size', '1080p', '--out', $captureGpuDir, '--json')
        if ($capture.ExitCode -ne 0) { $captureErrors += 1; continue }
        $captureTimes.Add($capture.ElapsedMs)
        if ($i -in @(10, 25, 50)) { $memorySamples["after$i"] = Get-WorkerMemory -Mode 'batch-gpu' }
    }
    if ($CaptureCount -notin @(10, 25, 50)) { $memorySamples["after$CaptureCount"] = Get-WorkerMemory -Mode 'batch-gpu' }
    $captureFiles = @(Get-ChildItem -LiteralPath $captureGpuDir -File -Filter '*.png' | Sort-Object Name)
    $badPngs = 0
    foreach ($file in $captureFiles) {
        $info = Get-PngInfo -Path $file.FullName
        if ($null -eq $info -or $info.width -ne 1920 -or $info.height -ne 1080) { $badPngs += 1 }
    }
    $captureStats = Get-Stats -Values $captureTimes.ToArray() -ErrorCount $captureErrors
    Assert-True ($captureErrors -eq 0 -and $captureStats.n -eq $CaptureCount) 'all measured 1080p preview captures succeed'
    Assert-True ($captureFiles.Count -eq ($WarmupCaptures + $CaptureCount)) 'capture directory contains warm-up plus measured PNGs'
    Assert-True ($badPngs -eq 0) 'all captured PNGs have valid signatures and 1920x1080 dimensions'

    $gpuStop = Invoke-Cli @('worker', 'stop', '--project', $projectName, '--json')
    Assert-True ($gpuStop.ExitCode -eq 0) 'batch-gpu worker stops after the capture run'
    Start-Sleep -Milliseconds 500
    $idleAfterGpu = Get-DaemonMemory

    $cpuStart = Invoke-Cli @('worker', 'start', '--project', $projectName, '--mode', 'batch-cpu', '--policy', 'warm', '--json')
    Assert-True ($cpuStart.ExitCode -eq 0) 'batch-cpu worker starts from stopped state'
    $cpuStartJson = $cpuStart.Text | ConvertFrom-Json
    Assert-True ($cpuStartJson.worker.state -eq 'READY') 'batch-cpu worker reaches READY'
    $cpuReadyMemory = Get-WorkerMemory -Mode 'batch-cpu'
    $cpuEditorReads = Measure-ToolLatency -ToolName 'unity_editor_state' -Samples $ReadSamples
    Assert-True ($cpuEditorReads.stats.errors -eq 0 -and $cpuEditorReads.stats.n -eq $ReadSamples) 'batch-cpu editor_state reads succeed'

    New-Item -ItemType Directory -Path $captureCpuDir -Force | Out-Null
    $cpuCapture = Invoke-Cli @('preview', 'scene', '--project', $projectName, '--size', '1080p', '--out', $captureCpuDir, '--json')
    $cpuCaptureOutcome = if ($cpuCapture.ExitCode -eq 0) { 'capture succeeded' } else { 'not available/not equivalent: exit ' + $cpuCapture.ExitCode + '; ' + (($cpuCapture.Text -replace '\s+', ' ').Trim()) }
    $cpuStop = Invoke-Cli @('worker', 'stop', '--project', $projectName, '--json')
    Assert-True ($cpuStop.ExitCode -eq 0) 'batch-cpu worker stops after the read run'
    Start-Sleep -Milliseconds 500
    $idleAfterWorkers = Get-DaemonMemory

    $report = [ordered]@{
        schemaVersion = 1
        phase = 10
        component = 'bench-matrix-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            powershell = $PSVersionTable.PSVersion.ToString()
            unity = '6000.6.0f1'
            executable = 'manou release binary'
            fixture = 'phase5-upm-fixture (warmed Library, disposable fixture)'
            runId = $runId
            parameters = [ordered]@{ captureCount = $CaptureCount; warmupCaptures = $WarmupCaptures; readSamples = $ReadSamples }
            workerPolicy = 'warm'
            captureSize = '1080p (1920x1080)'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        results = [ordered]@{
            daemon = [ordered]@{
                startupMs = [math]::Round($daemonStart.ElapsedMs, 3)
                pid = $daemonPid
                maxWorkers = $daemonStatus.maxWorkers
                defaultMode = $daemonStatus.defaultMode
                defaultPolicy = $daemonStatus.defaultPolicy
                idleMemory = $idleDaemon.memory
                idleAfterGpuStop = $idleAfterGpu
                idleAfterAllWorkersStopped = $idleAfterWorkers
                runningAfterWorkersStopped = $idleAfterWorkers.running
            }
            batchGpu = [ordered]@{
                startupMs = [math]::Round($gpuStart.ElapsedMs, 3)
                readyMemoryBeforeReads = $gpuReadyMemory
                editorStateReads = $gpuEditorReads
                sceneInfoReads = $gpuSceneReads
                capture = [ordered]@{ attempts = $CaptureCount; warmup = $WarmupCaptures; files = $captureFiles.Count; invalidPngs = $badPngs; stats = $captureStats; memory = $memorySamples }
                stopMs = [math]::Round($gpuStop.ElapsedMs, 3)
            }
            batchCpu = [ordered]@{
                startupMs = [math]::Round($cpuStart.ElapsedMs, 3)
                readyMemory = $cpuReadyMemory
                editorStateReads = $cpuEditorReads
                previewCapture = [ordered]@{ exitCode = $cpuCapture.ExitCode; elapsedMs = [math]::Round($cpuCapture.ElapsedMs, 3); outcome = $cpuCaptureOutcome }
                stopMs = [math]::Round($cpuStop.ElapsedMs, 3)
            }
            captures = [ordered]@{
                gpuDirectory = 'captures-gpu'
                gpuFiles = $captureFiles.Count
                gpuRenderedAt = '1080p'
                gpuMemoryBefore = $gpuBeforeCaptures
                gpuMemoryAfter = $memorySamples["after$CaptureCount"]
                daemonMemoryDuringIdle = $idleDaemon.memory
            }
        }
        limitations = @(
            'Single Windows 11 x64 machine, one simple fixture/scene, warm Library cache, and a simple cube/plane/camera/sun scene; results are not a complete Phase 10 methodology.',
            'Worker startup is a cold worker start with an idle supervisor daemon already running; daemon startup is measured separately. Repeated distributions, GUI mode, Node oracle baseline, hardware variation and project switching were not measured.',
            'CLI tool timings are end-to-end process invocations including IPC, worker lease and Unity bridge; they are not the in-process Runtime::call_tool timings in docs/evidence/phase-10/bench-smoke.json.',
            'Worker processTreePrivateMiB is the sum of private memory snapshots of the PIDs reported by supervisor worker.status at one point in time; missing samples are counted. SupervisorRssMiB is the sum of status RSS values and is not a shared-memory-safe working-set measurement. GPU memory, CPU idle/usage and queue-wait separation were not captured.',
            'Batch-cpu mode was measured for startup and simple reads only; its 1080p preview attempt outcome is recorded and is not treated as equivalent if GPU capture is unavailable.',
            'The 50-capture memory comparison uses 50 consecutive preview scene captures after two warm-up captures; the simple scene is not a texture-heavy production workload. No pass/fail memory target is asserted.',
            'The mock-bridge and worker read benchmarks previously recorded in docs/evidence/phase-10/bench-smoke.json are separate and not merged into these numbers.',
            'No GUI normal-editor or Node baseline exists in this run; the Phase 10 release gate remains blocked/not passed.'
        )
    }
    $reportDir = Split-Path -Parent $reportFullPath
    if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
    $report | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "Benchmark matrix smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    try {
        $reportDir = Split-Path -Parent $reportFullPath
        if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
        [ordered]@{
            schemaVersion = 1; phase = 10; component = 'bench-matrix-smoke'; status = 'failed'
            assertions = @($assertions | ForEach-Object { $_.label })
            assertionsPassed = $assertions.Count
            error = [string]$_.Exception.Message
        } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch { }
}
finally {
    if ($envConfigured) {
        try { Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json') | Out-Null } catch { }
    }
    foreach ($name in $oldEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $oldEnv[$name]) }
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }
