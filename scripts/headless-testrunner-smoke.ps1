param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\headless-testrunner-state'),
    [string]$Instance = 'headlesstests',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\headless-testrunner-smoke.json')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$projectName = [System.IO.Path]::GetFileName($projectRoot)

$env:MANO_SUPERVISOR_DIR = $stateRoot
$env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
$env:MANO_SUPERVISOR_INSTANCE = $Instance
$env:MANO_IDLE_CHECK_MS = '1000'
$env:MANO_WORKER_IDLE_MS = '180000'

$steps = [System.Collections.Generic.List[object]]::new()
$assertions = [System.Collections.Generic.List[object]]::new()
$testRuns = [System.Collections.Generic.List[object]]::new()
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
function RouteData {
    param($Entry)
    $json = $Entry.FullText | ConvertFrom-Json
    if ($null -ne $json.data) { return $json.data }
    return $json
}
function Add-Step {
    param($Entry, [string]$Label, [bool]$ExpectedError)
    $steps.Add([ordered]@{ tool = $Entry.Tool; label = $Label; expectedError = $ExpectedError; isError = $Entry.IsError; exitCode = $Entry.ExitCode; resultBytes = $Entry.FullText.Length; preview = if ($Entry.FullText.Length -gt 300) { $Entry.FullText.Substring(0, 300) } else { $Entry.FullText } })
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
function Assert-True {
    param([bool]$Condition, [string]$Label)
    if (-not $Condition) { throw "assertion failed [$Label]" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}
function Wait-Compiled {
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
        $result = Invoke-Cli @('compile', '--project', $projectName, '--wait-ms', '120000', '--json')
        $json = Convert-CliJson $result.Lines
        if ($result.ExitCode -eq 0 -and $json -and $json.success -eq $true -and @($json.compileErrors).Count -eq 0) {
            Write-Output 'Compiled and ready'
            return $json
        }
        if ($json -and $json.phase -eq 'compiled_with_errors') { throw "compilation produced errors: $($json.compileErrors -join ' | ')" }
        if ($json -and $json.phase -eq 'startup_failed') { throw "compile startup failed: $($json.error)" }
        Start-Sleep -Seconds 2
    }
    throw 'worker did not return to compiled/ready within 180 seconds'
}
function Wait-TestJob {
    param([string]$JobId, [int]$TimeoutSec = 180)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = $null
    while ((Get-Date) -lt $deadline) {
        $remaining = [math]::Max(5, [math]::Min(60, [int]($deadline - (Get-Date)).TotalSeconds))
        $entry = Invoke-ToolRaw -Tool 'unity_testing_get_job' -ToolArgs @{ jobId = $JobId; includeDetails = $true; waitTimeout = $remaining }
        if ($entry.IsError) {
            # The editor can briefly drop the bridge while entering/leaving PlayMode. Poll again.
            Start-Sleep -Seconds 2
            continue
        }
        $data = RouteData $entry
        $last = $data
        $status = [string]$data.status
        if ($status -in @('succeeded', 'failed', 'error', 'cancelled', 'canceled', 'timedout')) {
            return $data
        }
        Start-Sleep -Milliseconds 500
    }
    throw "test job $JobId did not reach a terminal state within $TimeoutSec seconds; last=$($last | ConvertTo-Json -Compress -Depth 8)"
}
function Run-TestFilter {
    param([string]$Mode, [string]$Filter, [int]$TimeoutSec = 180)
    $run = Step 'unity_testing_run_tests' @{ mode = $Mode; filter = $Filter } $null "test run start ($Mode/$Filter)"
    $startData = RouteData $run
    $jobId = [string]$startData.jobId
    if ([string]::IsNullOrEmpty($jobId)) {
        if ($startData.data -and $startData.data.jobId) { $jobId = [string]$startData.data.jobId; $startData = $startData.data }
    }
    if ([string]::IsNullOrEmpty($jobId)) { throw "testing_run_tests returned no jobId: $($run.FullText)" }
    $job = Wait-TestJob -JobId $jobId -TimeoutSec $TimeoutSec
    $record = [ordered]@{
        mode = $Mode; filter = $Filter; jobId = $jobId; status = $job.status; summary = $job.summary; progress = $job.progress
        tests = @($job.tests | ForEach-Object { [ordered]@{ name = $_.name; fullName = $_.fullName; status = $_.status; message = $_.message } })
    }
    $testRuns.Add($record)
    Write-Output ("Test job {0}: status={1} summary={2}" -f $JobId, $job.status, ($job.summary | ConvertTo-Json -Compress))
    return $job
}

$editAsmdef = @'
{
  "name": "ManoHeadlessTests.EditMode",
  "rootNamespace": "",
  "references": ["UnityEngine.TestRunner", "UnityEditor.TestRunner"],
  "includePlatforms": ["Editor"],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": true,
  "precompiledReferences": ["nunit.framework.dll"],
  "autoReferenced": false,
  "defineConstraints": ["UNITY_INCLUDE_TESTS"],
  "versionDefines": [],
  "noEngineReferences": false
}
'@
$playAsmdef = @'
{
  "name": "ManoHeadlessTests.PlayMode",
  "rootNamespace": "",
  "references": ["UnityEngine.TestRunner", "UnityEditor.TestRunner"],
  "includePlatforms": [],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": true,
  "precompiledReferences": ["nunit.framework.dll"],
  "autoReferenced": false,
  "defineConstraints": ["UNITY_INCLUDE_TESTS"],
  "versionDefines": [],
  "noEngineReferences": false
}
'@
$editTests = @'
using NUnit.Framework;
using UnityEditor;
using UnityEngine;

public class HeadlessAuthoringTests
{
    [Test]
    public void EditMode_SceneAndPrefabAuthoringWorks()
    {
        var go = GameObject.CreatePrimitive(PrimitiveType.Cube);
        go.name = "HeadlessTestCube";
        go.transform.position = new Vector3(2, 3, 4);
        Assert.IsNotNull(go.GetComponent<MeshRenderer>());

        const string prefabPath = "Assets/ManoHeadlessTests/HeadlessSmokePrefab.prefab";
        var prefab = PrefabUtility.SaveAsPrefabAsset(go, prefabPath);
        Assert.IsNotNull(prefab, "prefab asset was not saved");
        Object.DestroyImmediate(go);

        var instance = (GameObject)PrefabUtility.InstantiatePrefab(prefab);
        Assert.IsNotNull(instance);
        Assert.AreEqual(new Vector3(2, 3, 4), instance.transform.position);
        Object.DestroyImmediate(instance);
        Assert.IsTrue(AssetDatabase.DeleteAsset(prefabPath));
    }
}

public class HeadlessFailureTests
{
    [Test]
    public void IntentionalFailureForRunnerReporting()
    {
        Assert.Fail("intentional failure for runner reporting");
    }
}
'@
$playTests = @'
using System.Collections;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.TestTools;

public class HeadlessPlayModeTests
{
    [UnityTest]
    public IEnumerator PlayMode_RunsFramesWithoutGui()
    {
        var go = new GameObject("PlayModeProbe");
        go.AddComponent<BoxCollider>();
        yield return null;
        yield return null;
        Assert.IsNotNull(go.GetComponent<BoxCollider>());
        Object.Destroy(go);
    }
}
'@

try {
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    $testsRoot = Join-Path $projectRoot 'Assets\ManoHeadlessTests'
    if (Test-Path $testsRoot) { Remove-Item -Recurse -Force -LiteralPath $testsRoot }
    New-Item -ItemType Directory -Force -Path (Join-Path $testsRoot 'EditMode'), (Join-Path $testsRoot 'PlayMode') | Out-Null
    Set-Content -LiteralPath (Join-Path $testsRoot 'EditMode\ManoHeadlessTests.EditMode.asmdef') -Value $editAsmdef -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $testsRoot 'EditMode\HeadlessAuthoringTests.cs') -Value $editTests -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $testsRoot 'PlayMode\ManoHeadlessTests.PlayMode.asmdef') -Value $playAsmdef -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $testsRoot 'PlayMode\HeadlessPlayModeTests.cs') -Value $playTests -Encoding UTF8
    foreach ($relative in @('Assets\ManoHeadlessTestsScene.unity', 'Assets\ManoHeadlessTestsScene.unity.meta', 'Assets\ManoHeadlessTestsCleanup.unity', 'Assets\ManoHeadlessTestsCleanup.unity.meta')) {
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
    $null = Wait-Compiled

    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoHeadlessTestsScene.unity'; overwrite = $true } 'ManoHeadlessTestsScene'

    # Test discovery without a GUI Editor.
    $listEdit = Step 'unity_testing_list_tests' @{ mode = 'EditMode'; nameFilter = 'HeadlessAuthoringTests'; maxResults = 100 }
    $listEditData = RouteData $listEdit
    Assert-True ([int]$listEditData.totalTests -ge 1 -and $listEdit.FullText.Contains('HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks')) 'EditMode test is discoverable'
    $listPlay = Step 'unity_testing_list_tests' @{ mode = 'PlayMode'; nameFilter = 'HeadlessPlayModeTests'; maxResults = 100 }
    $listPlayData = RouteData $listPlay
    Assert-True ([int]$listPlayData.totalTests -ge 1 -and $listPlay.FullText.Contains('HeadlessPlayModeTests.PlayMode_RunsFramesWithoutGui')) 'PlayMode test is discoverable'

    # EditMode pass.
    $editJob = Run-TestFilter -Mode 'EditMode' -Filter 'HeadlessAuthoringTests' -TimeoutSec 180
    Assert-True ($editJob.status -eq 'succeeded' -and [int]$editJob.summary.total -ge 1 -and [int]$editJob.summary.passed -ge 1 -and [int]$editJob.summary.failed -eq 0) 'EditMode test passed'
    $foundEdit = @($editJob.tests | Where-Object { $_.fullName -like '*HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks' })
    Assert-True ($foundEdit.Count -ge 1 -and $foundEdit[0].status -eq 'Passed') 'EditMode test result is present and Passed'

    # EditMode failure reporting.
    $failJob = Run-TestFilter -Mode 'EditMode' -Filter 'HeadlessFailureTests' -TimeoutSec 120
    Assert-True ($failJob.status -eq 'failed' -and [int]$failJob.summary.failed -ge 1) 'deliberate EditMode failure is reported as failed'
    $foundFail = @($failJob.tests | Where-Object { $_.fullName -like '*HeadlessFailureTests.IntentionalFailureForRunnerReporting' })
    Assert-True ($foundFail.Count -ge 1 -and ([string]$foundFail[0].message).Contains('intentional failure')) 'failed EditMode test includes its assertion message'

    # PlayMode pass (the test runner enters Play Mode programmatically; no GUI window is opened).
    $playJob = Run-TestFilter -Mode 'PlayMode' -Filter 'HeadlessPlayModeTests' -TimeoutSec 240
    Assert-True ($playJob.status -eq 'succeeded' -and [int]$playJob.summary.total -ge 1 -and [int]$playJob.summary.passed -ge 1 -and [int]$playJob.summary.failed -eq 0) 'PlayMode test passed'
    $foundPlay = @($playJob.tests | Where-Object { $_.fullName -like '*HeadlessPlayModeTests.PlayMode_RunsFramesWithoutGui' })
    Assert-True ($foundPlay.Count -ge 1 -and $foundPlay[0].status -eq 'Passed') 'PlayMode test result is present and Passed'

    $null = Step 'unity_scene_info' @{}
    $report = [ordered]@{
        schemaVersion = 1
        component = 'headless-testrunner-smoke'
        status = 'pass'
        fixture = $projectName
        worker = $workerJson.worker
        guiLaunched = $false
        testRuns = $testRuns
        steps = $steps
        assertions = $assertions
        notExecuted = @(
            'Long-running PlayMode interaction/input and build-player tests are Phase-8 work.',
            'Test result pagination/retention and job cancellation paths are not part of this first headless test-runner check.'
        )
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "Headless test-runner smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoHeadlessTestsCleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1; component = 'headless-testrunner-smoke'; status = 'failed'; fixture = $projectName
            error = "$failure"; testRuns = $testRuns; steps = $steps; assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
