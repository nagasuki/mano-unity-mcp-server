param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-edge-state'),
    [string]$Instance = 'p5edge',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-edge-smoke.json')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$projectName = [System.IO.Path]::GetFileName($projectRoot)

$env:MANO_SUPERVISOR_DIR = $stateRoot
$env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
$env:MANO_SUPERVISOR_INSTANCE = $Instance
$env:MANO_IDLE_CHECK_MS = '1000'
$env:MANO_WORKER_IDLE_MS = '120000'

$steps = [System.Collections.Generic.List[object]]::new()
$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null

function Invoke-Cli {
    param([string[]]$Arguments)
    $output = & $Exe @Arguments 2>&1
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Lines = @($output) }
}
function Convert-CliJson {
    param([object[]]$Lines)
    foreach ($line in $Lines) {
        $text = ([string]$line).Trim()
        if ($text.StartsWith('{')) { try { return $text | ConvertFrom-Json } catch { } }
    }
    return $null
}
function Invoke-ToolRaw {
    param([string]$Tool, [hashtable]$ToolArgs)
    $argsPath = Join-Path $stateRoot 'last-tool-args.json'
    ($ToolArgs | ConvertTo-Json -Compress -Depth 25) | Set-Content -LiteralPath $argsPath -Encoding UTF8
    $result = Invoke-Cli @('call', $Tool, '--project', $projectName, '--args-file', $argsPath, '--json')
    $raw = ($result.Lines -join "`n").Trim()
    $parsed = Convert-CliJson $result.Lines
    $isError = $null -eq $parsed -or $parsed.isError -ne $false -or $result.ExitCode -ne 0
    $text = ''
    if ($parsed -and $parsed.content) {
        $first = @($parsed.content | Where-Object { $_.type -eq 'text' } | Select-Object -First 1)
        if ($first.Count -gt 0) { $text = [string]$first[0].text }
    }
    return [pscustomobject]@{ Tool = $Tool; ExitCode = $result.ExitCode; IsError = [bool]$isError; FullText = $text; Raw = $raw; Parsed = $parsed }
}
function Add-Step {
    param($Entry, [string]$Label, [bool]$ExpectedError)
    $steps.Add([ordered]@{ tool = $Entry.Tool; label = $Label; expectedError = $ExpectedError; isError = $Entry.IsError; exitCode = $Entry.ExitCode; resultBytes = $Entry.FullText.Length; preview = if ($Entry.FullText.Length -gt 200) { $Entry.FullText.Substring(0, 200) } else { $Entry.FullText } })
}
function Step {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$ExpectText, [string]$Label = $Tool)
    $entry = Invoke-ToolRaw -Tool $Tool -ToolArgs $ToolArgs
    Add-Step -Entry $entry -Label $Label -ExpectedError $false
    if ($entry.IsError) { throw "$Label failed (exit $($entry.ExitCode)): $($entry.Raw)" }
    if ($ExpectText -and -not $entry.FullText.Contains($ExpectText)) { throw "$Label succeeded but result did not contain '$ExpectText': $($entry.FullText)" }
    Write-Output ("OK {0}" -f $Label)
    return $entry
}
function StepError {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$ExpectErrorText, [string]$Label = "$Tool (expected error)")
    $entry = Invoke-ToolRaw -Tool $Tool -ToolArgs $ToolArgs
    Add-Step -Entry $entry -Label $Label -ExpectedError $true
    if (-not $entry.IsError) { throw "$Label unexpectedly succeeded: $($entry.FullText)" }
    if ($ExpectErrorText -and -not $entry.Raw.Contains($ExpectErrorText)) { throw "$Label did not contain expected error text '$ExpectErrorText': $($entry.Raw)" }
    Write-Output ("OK (error) {0}" -f $Label)
    return $entry
}
function RouteData {
    param($Entry)
    $json = $Entry.FullText | ConvertFrom-Json
    if ($null -ne $json.data) { return $json.data }
    return $json
}
function Assert-True {
    param([bool]$Condition, [string]$Label)
    if (-not $Condition) { throw "assertion failed [$Label]" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}
function Assert-Number {
    param($Actual, [double]$Expected, [string]$Label)
    if ([math]::Abs([double]$Actual - $Expected) -gt 0.0001) { throw "assertion failed [$Label]: expected $Expected, got $Actual" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}

try {
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    foreach ($relative in @('Assets\ManoEdgeScene.unity', 'Assets\ManoEdgeScene.unity.meta', 'Assets\ManoEdgeCleanup.unity', 'Assets\ManoEdgeCleanup.unity.meta')) {
        $target = Join-Path $projectRoot $relative
        if (Test-Path $target) { Remove-Item -Recurse -Force -LiteralPath $target }
    }
    $added = Invoke-Cli @('project', 'add', '--path', $projectRoot, '--json')
    if ($added.ExitCode -ne 0) { throw "project add failed: $($added.Lines -join ' ')" }
    $daemonStart = Invoke-Cli @('daemon', 'start', '--json')
    if ($daemonStart.ExitCode -ne 0) { throw "daemon start failed: $($daemonStart.Lines -join ' ')" }
    $workerResult = Invoke-Cli @('worker', 'start', '--project', $projectName, '--json')
    if ($workerResult.ExitCode -ne 0) { throw "worker start failed: $($workerResult.Lines -join ' ')" }
    $workerJson = Convert-CliJson $workerResult.Lines

    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoEdgeScene.unity'; overwrite = $true } 'ManoEdgeScene'

    # Same-name children under different parents are resolved by full path.
    $null = Step 'unity_gameobject_create' @{ name = 'ParentA'; primitiveType = 'Empty' }
    $null = Step 'unity_gameobject_create' @{ name = 'ParentB'; primitiveType = 'Empty' }
    $null = Step 'unity_gameobject_create' @{ name = 'Twin'; primitiveType = 'Cube'; parent = 'ParentA'; position = @{ x = 1; y = 0; z = 0 } }
    $null = Step 'unity_gameobject_create' @{ name = 'Twin'; primitiveType = 'Sphere'; parent = 'ParentB'; position = @{ x = 2; y = 0; z = 0 } }
    $twinA = RouteData (Step 'unity_gameobject_info' @{ path = 'ParentA/Twin' })
    $twinB = RouteData (Step 'unity_gameobject_info' @{ path = 'ParentB/Twin' })
    Assert-True ($twinA.hierarchyPath -eq 'ParentA/Twin' -and [math]::Abs([double]$twinA.position.x - 1) -lt 0.0001) 'path lookup resolves ParentA/Twin uniquely'
    Assert-True ($twinB.hierarchyPath -eq 'ParentB/Twin' -and [math]::Abs([double]$twinB.position.x - 2) -lt 0.0001) 'path lookup resolves ParentB/Twin uniquely'

    # Duplicate sibling names are disambiguated by returned instanceId.
    $dup1 = RouteData (Step 'unity_gameobject_create' @{ name = 'Dup'; primitiveType = 'Cube'; position = @{ x = 0; y = 0; z = 0 } })
    $dup2 = RouteData (Step 'unity_gameobject_create' @{ name = 'Dup'; primitiveType = 'Sphere'; position = @{ x = 0; y = 2; z = 0 } })
    $dup1Id = [string]$dup1.instanceId
    $dup2Id = [string]$dup2.instanceId
    Assert-True ($dup1Id -ne $dup2Id) 'duplicate-named siblings receive distinct instanceIds'
    $null = Step 'unity_gameobject_set_transform' @{ instanceId = $dup1Id; position = @{ x = 7; y = 0; z = 0 } }
    $dup1Info = RouteData (Step 'unity_gameobject_info' @{ instanceId = $dup1Id })
    $dup2Info = RouteData (Step 'unity_gameobject_info' @{ instanceId = $dup2Id })
    Assert-Number $dup1Info.position.x 7 'instanceId update hit the first Dup'
    Assert-Number $dup2Info.position.x 0 'instanceId update did not move the second Dup'
    $dupsOn = RouteData (Step 'unity_search_by_name' @{ name = 'Dup'; includeInactive = $true; limit = 20 })
    Assert-True ($dupsOn.totalFound -eq 2) 'search_by_name finds both duplicate-named siblings'
    $null = Step 'unity_gameobject_set_active' @{ instanceId = $dup1Id; active = $false }
    $dupsInactive = RouteData (Step 'unity_search_by_name' @{ name = 'Dup'; includeInactive = $true; limit = 20 })
    $dupsActiveOnly = RouteData (Step 'unity_search_by_name' @{ name = 'Dup'; includeInactive = $false; limit = 20 })
    Assert-True ($dupsInactive.totalFound -eq 2 -and $dupsActiveOnly.totalFound -eq 1) 'includeInactive distinguishes active and inactive duplicate names'

    # Inactive object still resolves by path and persists its inactive state.
    $null = Step 'unity_gameobject_create' @{ name = 'HiddenChild'; primitiveType = 'Capsule'; parent = 'ParentA'; position = @{ x = 3; y = 0; z = 0 } }
    $null = Step 'unity_gameobject_set_active' @{ path = 'ParentA/HiddenChild'; active = $false }
    $hidden = RouteData (Step 'unity_gameobject_info' @{ path = 'ParentA/HiddenChild' })
    Assert-True ($hidden.active -eq $false -and $hidden.activeInHierarchy -eq $false) 'inactive object resolves by path with active=false'
    $null = StepError 'unity_gameobject_info' @{ path = 'ParentA/NoSuchChild' } 'not found' 'missing path lookup is an error'

    # Save/reopen persistence for duplicate names and inactive objects.
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoEdgeScene.unity'; overwrite = $true } 'ManoEdgeScene'
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_scene_open' @{ path = 'Assets/ManoEdgeScene.unity'; discardUnsavedChanges = $true } 'ManoEdgeScene'
    $twinAAfter = RouteData (Step 'unity_gameobject_info' @{ path = 'ParentA/Twin' })
    $hiddenAfter = RouteData (Step 'unity_gameobject_info' @{ path = 'ParentA/HiddenChild' })
    Assert-Number $twinAAfter.position.x 1 'duplicate-name path lookup persists across reopen'
    Assert-True ($hiddenAfter.active -eq $false) 'inactive state persists across reopen'
    $dupsAfterAll = RouteData (Step 'unity_search_by_name' @{ name = 'Dup'; includeInactive = $true; limit = 20 })
    $dupsAfterActive = RouteData (Step 'unity_search_by_name' @{ name = 'Dup'; includeInactive = $false; limit = 20 })
    Assert-True ($dupsAfterAll.totalFound -eq 2 -and $dupsAfterActive.totalFound -eq 1) 'inactive duplicate remains excluded from active-only search after reopen'

    # Undo in the same editor session.
    $null = Step 'unity_gameobject_create' @{ name = 'UndoEdgeProbe'; primitiveType = 'Cube' }
    $undoCall = Invoke-Cli @('call', 'unity_gameobject_create', '--project', $projectName, '--agent-id', 'edge-undo-agent', '--args', '{"name":"UndoEdgeProbeAgent","primitiveType":"Cube"}', '--json')
    if ($undoCall.ExitCode -ne 0) { throw "edge undo-agent create failed: $($undoCall.Lines -join ' ')" }
    $null = Step 'unity_undo_last' @{ agentId = 'edge-undo-agent' } 'UndoEdgeProbeAgent'
    $hierarchy = Step 'unity_scene_hierarchy' @{} 'ParentA'
    Assert-True (-not $hierarchy.FullText.Contains('UndoEdgeProbeAgent')) 'UndoLast removed the agent-created object in-session'

    $report = [ordered]@{
        schemaVersion = 1; phase = 5; status = 'pass'; component = 'native-edge-cases-smoke'
        fixture = $projectName; worker = $workerJson.worker
        steps = $steps; assertions = $assertions
        notExecuted = @('Ambiguity policy for a bare duplicate sibling path without instanceId was not asserted because Unity GameObject.Find order is unspecified; tools accept instanceId for deterministic targeting.')
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "Edge smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoEdgeCleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1; phase = 5; status = 'failed'; component = 'native-edge-cases-smoke'
            fixture = $projectName; error = "$failure"; steps = $steps; assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
