param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-details-state'),
    [string]$Instance = 'p5details',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-authoring-details.json')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$projectName = [System.IO.Path]::GetFileName($projectRoot)
$agent = 'phase5-details'
$smokeTag = 'ManoSmoke' + ([guid]::NewGuid().ToString('N').Substring(0, 6))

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
    $exit = $LASTEXITCODE
    return [pscustomobject]@{ ExitCode = $exit; Lines = @($output) }
}

function Convert-CliJson {
    param([object[]]$Lines)
    foreach ($line in $Lines) {
        $text = ([string]$line).Trim()
        if ($text.StartsWith('{')) {
            try { return $text | ConvertFrom-Json } catch { }
        }
    }
    return $null
}

function Invoke-ToolRaw {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$Agent = $agent)
    $argsPath = Join-Path $stateRoot 'last-tool-args.json'
    ($ToolArgs | ConvertTo-Json -Compress -Depth 25) | Set-Content -LiteralPath $argsPath -Encoding UTF8
    $result = Invoke-Cli @('call', $Tool, '--project', $projectName, '--agent-id', $Agent, '--args-file', $argsPath, '--json')
    $raw = ($result.Lines -join "`n").Trim()
    $parsed = Convert-CliJson $result.Lines
    $isError = $null -eq $parsed -or $parsed.isError -ne $false -or $result.ExitCode -ne 0
    $text = ''
    if ($parsed -and $parsed.content) {
        $first = @($parsed.content | Where-Object { $_.type -eq 'text' } | Select-Object -First 1)
        if ($first.Count -gt 0) { $text = [string]$first[0].text }
    }
    return [pscustomobject]@{
        Tool = $Tool
        ExitCode = $result.ExitCode
        IsError = [bool]$isError
        FullText = $text
        Raw = $raw
        Parsed = $parsed
    }
}

function Add-Step {
    param($Entry, [string]$Label, [bool]$ExpectedError)
    $steps.Add([ordered]@{
        tool = $Entry.Tool
        label = $Label
        expectedError = $ExpectedError
        isError = $Entry.IsError
        exitCode = $Entry.ExitCode
        resultBytes = $Entry.FullText.Length
        preview = if ($Entry.FullText.Length -gt 200) { $Entry.FullText.Substring(0, 200) } else { $Entry.FullText }
    })
}

function Step {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$ExpectText, [string]$Label = $Tool)
    $entry = Invoke-ToolRaw -Tool $Tool -ToolArgs $ToolArgs
    Add-Step -Entry $entry -Label $Label -ExpectedError $false
    if ($entry.IsError) {
        throw "$Label failed (exit $($entry.ExitCode)): $($entry.Raw)"
    }
    if ($ExpectText -and -not $entry.FullText.Contains($ExpectText)) {
        throw "$Label succeeded but result did not contain '$ExpectText': $($entry.FullText)"
    }
    Write-Output ("OK {0}" -f $Label)
    return $entry
}

function StepError {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$ExpectErrorText, [string]$Label = "$Tool (expected error)")
    $entry = Invoke-ToolRaw -Tool $Tool -ToolArgs $ToolArgs
    Add-Step -Entry $entry -Label $Label -ExpectedError $true
    if (-not $entry.IsError) {
        throw "$Label unexpectedly succeeded: $($entry.FullText)"
    }
    if ($ExpectErrorText -and -not $entry.Raw.Contains($ExpectErrorText)) {
        throw "$Label did not contain expected error text '$ExpectErrorText': $($entry.Raw)"
    }
    Write-Output ("OK (error) {0}" -f $Label)
    return $entry
}

function Assert-Contains {
    param([string]$Text, [string]$Needle, [string]$Label)
    if (-not $Text.Contains($Needle)) {
        throw "assertion failed [$Label]: missing '$Needle' in '$Text'"
    }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}

function Wait-Compiled {
    for ($attempt = 0; $attempt -lt 75; $attempt++) {
        $result = Invoke-Cli @('compile', '--project', $projectName, '--wait-ms', '120000', '--json')
        $json = Convert-CliJson $result.Lines
        if ($result.ExitCode -eq 0 -and $json -and $json.success -eq $true -and @($json.compileErrors).Count -eq 0) {
            Write-Output "Compiled and ready"
            return $json
        }
        if ($json -and $json.phase -eq 'compiled_with_errors') {
            throw "compilation produced errors: $($json.compileErrors -join ' | ')"
        }
        if ($json -and $json.phase -eq 'startup_failed') {
            throw "compile startup failed: $($json.error)"
        }
        Start-Sleep -Seconds 2
    }
    throw "worker did not return to compiled/ready within 150 seconds"
}

$soScriptContent = @'
using UnityEngine;

public class ManoProbeSO : ScriptableObject
{
    public string label = "initial";
    public int count = 1;
}
'@
$scriptContent = @'
using UnityEngine;

// Deliberately defined in a file whose name does not match the class. The
// ScriptableObject creation route must refuse to create an asset for this type.
public class ManoMismatchedSO : ScriptableObject
{
    public int value = 1;
}

public class ManoAuthoringProbe : MonoBehaviour
{
    public GameObject target;
    public ManoProbeSO data;
}
'@
$scriptUpdated = $scriptContent + "`n// Mano script_update smoke marker`n"

try {
    # Isolate this run and remove only the disposable test assets created by a previous run.
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    foreach ($relative in @('Assets\ManoTest', 'Assets\ManoAsmdef', 'Assets\ManoAsmref', 'Assets\ManoPlatformGuard', 'Assets\ManoPhase5b.unity', 'Assets\ManoPhase5b.unity.meta')) {
        $target = Join-Path $projectRoot $relative
        if (Test-Path $target) { Remove-Item -Recurse -Force -LiteralPath $target }
    }
    $externalDir = Join-Path $stateRoot 'external'
    New-Item -ItemType Directory -Force -Path $externalDir | Out-Null
    $importSource = Join-Path $externalDir 'mano-import.txt'
    Set-Content -LiteralPath $importSource -Value 'mano-import-smoke' -Encoding UTF8

    $added = Invoke-Cli @('project', 'add', '--path', $projectRoot, '--json')
    if ($added.ExitCode -ne 0) { throw "project add failed: $($added.Lines -join ' ')" }
    $daemonStart = Invoke-Cli @('daemon', 'start', '--json')
    if ($daemonStart.ExitCode -ne 0) { throw "daemon start failed: $($daemonStart.Lines -join ' ')" }
    $workerResult = Invoke-Cli @('worker', 'start', '--project', $projectName, '--json')
    if ($workerResult.ExitCode -ne 0) { throw "worker start failed: $($workerResult.Lines -join ' ')" }
    $workerJson = Convert-CliJson $workerResult.Lines

    # Initial scene and objects.
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_gameobject_create' @{ name = 'DetailCube'; primitiveType = 'Cube'; position = @{ x = 1; y = 2; z = 3 } }
    $null = Step 'unity_gameobject_create' @{ name = 'DetailSphere'; primitiveType = 'Sphere'; parent = 'DetailCube' }
    $null = Step 'unity_gameobject_create' @{ name = 'ReferenceTarget'; primitiveType = 'Empty'; position = @{ x = 5; y = 0; z = 0 } }

    # Guard: a dirty scene must not be replaced by scene/new without an explicit flag.
    $null = StepError 'unity_scene_new' @{} 'unsaved' 'scene_new dirty-scene guard'
    $hierarchy = Step 'unity_scene_hierarchy' @{} 'DetailCube' 'hierarchy after refused scene_new'
    # Give the disposable scene a path early so a safe cleanup can discard
    # later test changes; unnamed dirty scenes are intentionally refused.
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoPhase5b.unity'; overwrite = $true } 'ManoPhase5b'

    # Script create/read/update + source-overwrite guards. Each ScriptableObject
    # type is defined in its own matching file so Unity has a valid MonoScript.
    $null = Step 'unity_script_create' @{ path = 'Assets/ManoTest/ManoProbeSO.cs'; content = $soScriptContent; className = 'ManoProbeSO'; overwrite = $true }
    $null = Wait-Compiled
    $null = Step 'unity_script_create' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs'; content = $scriptContent; className = 'ManoAuthoringProbe'; overwrite = $true }
    $null = Wait-Compiled
    $null = Step 'unity_script_read' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs' } 'ManoProbeSO'
    $null = StepError 'unity_script_create' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs'; content = '// must not overwrite'; overwrite = $false } 'overwrite' 'script_create overwrite guard'
    $null = StepError 'unity_script_update' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs'; content = '' } 'content is required' 'script_update empty-content guard'
    $null = Step 'unity_script_update' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs'; content = $scriptUpdated }
    $null = Wait-Compiled
    $null = Step 'unity_script_read' @{ path = 'Assets/ManoTest/ManoAuthoringProbe.cs' } 'Mano script_update smoke marker'

    # ScriptableObject authoring: a file-mismatched type must fail closed, while
    # the correctly filed type must persist through save/reopen.
    $null = Step 'unity_scriptableobject_list_types' @{ filter = 'ManoProbeSO'; includeEngine = $false } 'ManoProbeSO'
    $null = StepError 'unity_scriptableobject_create' @{ type = 'ManoMismatchedSO'; path = 'Assets/ManoTest/ManoMismatchedSO.asset'; overwrite = $true } 'MonoScript' 'scriptableobject_create mismatched-file guard'
    if (Test-Path (Join-Path $projectRoot 'Assets/ManoTest/ManoMismatchedSO.asset')) { throw 'mismatched ScriptableObject type created an asset' }
    $null = Step 'unity_scriptableobject_create' @{ type = 'ManoProbeSO'; path = 'Assets/ManoTest/ManoProbeSO.asset'; overwrite = $true } 'ManoProbeSO'
    $null = Step 'unity_scriptableobject_info' @{ path = 'Assets/ManoTest/ManoProbeSO.asset' } 'label'
    $null = Step 'unity_scriptableobject_set_field' @{ path = 'Assets/ManoTest/ManoProbeSO.asset'; field = 'label'; value = 'hello-mano' }
    $null = Step 'unity_scriptableobject_set_field' @{ path = 'Assets/ManoTest/ManoProbeSO.asset'; field = 'count'; value = 7 }
    $soInfo = Step 'unity_scriptableobject_info' @{ path = 'Assets/ManoTest/ManoProbeSO.asset' } 'hello-mano'

    # Component authoring, ObjectReference wiring, batch wiring, removal.
    $null = Step 'unity_component_add' @{ gameObjectPath = 'DetailCube'; componentType = 'ManoAuthoringProbe' }
    $null = Step 'unity_component_add' @{ gameObjectPath = 'DetailCube'; componentType = 'Rigidbody' }
    $props = Step 'unity_component_get_properties' @{ gameObjectPath = 'DetailCube'; componentType = 'ManoAuthoringProbe' } 'target'
    $referenceable = Step 'unity_component_get_referenceable' @{ path = 'DetailCube'; componentType = 'ManoAuthoringProbe'; propertyName = 'target' } 'ReferenceTarget'
    $null = Step 'unity_component_set_reference' @{
        path = 'DetailCube'; componentType = 'ManoAuthoringProbe'; propertyName = 'target'; referenceGameObject = 'ReferenceTarget'
    }
    $null = Step 'unity_component_set_reference' @{
        path = 'DetailCube'; componentType = 'ManoAuthoringProbe'; propertyName = 'data'; assetPath = 'Assets/ManoTest/ManoProbeSO.asset'
    }
    $props = Step 'unity_component_get_properties' @{ gameObjectPath = 'DetailCube'; componentType = 'ManoAuthoringProbe' } 'ReferenceTarget'
    $null = Step 'unity_component_batch_wire' @{
        references = @(
            @{ path = 'DetailCube'; componentType = 'ManoAuthoringProbe'; propertyName = 'target'; referenceGameObject = 'DetailSphere' },
            @{ path = 'DetailCube'; componentType = 'ManoAuthoringProbe'; propertyName = 'data'; assetPath = 'Assets/ManoTest/ManoProbeSO.asset' }
        )
    } 'succeeded'
    $props = Step 'unity_component_get_properties' @{ gameObjectPath = 'DetailCube'; componentType = 'ManoAuthoringProbe' } 'DetailSphere'
    $null = Step 'unity_component_remove' @{ gameObjectPath = 'DetailCube'; componentType = 'Rigidbody' }
    $null = StepError 'unity_component_get_properties' @{ gameObjectPath = 'DetailCube'; componentType = 'Rigidbody' } 'not found' 'component_remove verification'

    # Tag, layer and static flags.
    $null = Step 'unity_taglayer_info' @{}
    $null = Step 'unity_taglayer_add_tag' @{ tag = $smokeTag }
    $null = Step 'unity_taglayer_set_tag' @{ path = 'DetailCube'; tag = $smokeTag }
    $null = Step 'unity_taglayer_set_layer' @{ path = 'DetailCube'; layerName = 'UI'; includeChildren = $false }
    $null = Step 'unity_taglayer_set_static' @{ path = 'DetailCube'; isStatic = $true; includeChildren = $false }
    $tagInfo = Step 'unity_taglayer_info' @{} $smokeTag
    $cubeInfo = Step 'unity_gameobject_info' @{ path = 'DetailCube' } $smokeTag

    # Project settings: set, read back, restore benign defaults.
    $null = Step 'unity_settings_quality' @{}
    $null = Step 'unity_settings_set_quality_level' @{ level = '0' }
    $null = Step 'unity_settings_physics' @{}
    $null = Step 'unity_settings_set_physics' @{
        gravity = @{ x = 0; y = -9.81; z = 0 }; defaultSolverIterations = 6; sleepThreshold = 0.005; bounceThreshold = 2; defaultContactOffset = 0.01; queriesHitTriggers = $true
    }
    $null = Step 'unity_settings_set_time' @{ fixedDeltaTime = 0.02; maximumDeltaTime = 0.33333334; timeScale = 1.5 }
    $timeSettings = Step 'unity_settings_time' @{} '1.5'
    $null = Step 'unity_settings_set_time' @{ fixedDeltaTime = 0.02; maximumDeltaTime = 0.33333334; timeScale = 1 }
    $null = Step 'unity_settings_set_player' @{
        companyName = 'Mano Studio'; productName = 'Mano Authoring Fixture'; bundleVersion = '0.5.0'; runInBackground = $true
    }
    $playerSettings = Step 'unity_settings_player' @{} 'Mano Studio'
    $null = Step 'unity_settings_render_pipeline' @{}

    # Search/read routes.
    $null = Step 'unity_search_by_component' @{ componentType = 'ManoAuthoringProbe'; includeInactive = $true; limit = 20 } 'DetailCube'
    $byTag = Step 'unity_search_by_tag' @{ tag = $smokeTag; limit = 20 } 'DetailCube'
    $byLayer = Step 'unity_search_by_layer' @{ layer = 'UI'; limit = 20 } 'DetailCube'
    $byName = Step 'unity_search_by_name' @{ name = 'Detail'; includeInactive = $true; limit = 20 } 'DetailSphere'
    $null = Step 'unity_search_assets' @{ query = 'ManoProbeSO'; maxResults = 20 } 'ManoProbeSO'
    $null = Step 'unity_search_missing_references' @{ scope = 'all'; limit = 20 }
    $null = Step 'unity_search_by_shader' @{ shader = 'Standard'; limit = 20 }
    $null = Step 'unity_scene_stats' @{}
    $null = Step 'unity_scene_info' @{}
    $null = Step 'unity_selection_set' @{ path = 'DetailCube' }
    $sel = Step 'unity_selection_get' @{} 'DetailCube'
    $null = Step 'unity_selection_find_by_type' @{ typeName = 'MeshRenderer'; limit = 20 } 'DetailCube'
    # SceneView has no active instance in batch; this is a GUI-bound route, not a batch success.
    $focus = Invoke-ToolRaw -Tool 'unity_selection_focus_scene_view' -ToolArgs @{ path = 'DetailCube' }
    Add-Step -Entry $focus -Label 'selection_focus_scene_view (exploratory)' -ExpectedError $true
    if (-not $focus.IsError) { throw "selection_focus_scene_view unexpectedly succeeded without a GUI SceneView: $($focus.FullText)" }
    Assert-Contains $focus.FullText 'mode_required' 'selection_focus_scene_view returns structured mode_required in batch'
    Assert-Contains $focus.FullText 'safeAlternative' 'selection_focus_scene_view provides a safe alternative in its mode_required response'

    # Save/reopen persistence + scene_open dirty guard.
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoPhase5b.unity'; overwrite = $true } 'ManoPhase5b'
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_scene_open' @{ path = 'Assets/ManoPhase5b.unity'; discardUnsavedChanges = $true }
    $reopened = Step 'unity_scene_hierarchy' @{} 'DetailCube'
    $persistedProps = Step 'unity_component_get_properties' @{ gameObjectPath = 'DetailCube'; componentType = 'ManoAuthoringProbe' } 'DetailSphere'
    Assert-Contains $persistedProps.FullText 'ManoProbeSO' 'reopened scene retained serialized SO reference'
    $null = Step 'unity_gameobject_create' @{ name = 'DirtyAfterSave'; primitiveType = 'Empty' }
    $null = StepError 'unity_scene_open' @{ path = 'Assets/ManoPhase5b.unity' } 'unsaved' 'scene_open dirty-scene guard'
    $null = Step 'unity_scene_open' @{ path = 'Assets/ManoPhase5b.unity'; discardUnsavedChanges = $true }

    # Asset import/list/delete and overwrite/folder guards.
    $null = Step 'unity_asset_import' @{ sourcePath = $importSource; destinationPath = 'Assets/ManoTest/mano-import.txt'; overwrite = $true } 'imported'
    $listed = Step 'unity_asset_list' @{ folder = 'Assets/ManoTest'; search = 'mano-import'; recursive = $true; maxResults = 20 } 'mano-import.txt'
    $null = StepError 'unity_asset_import' @{ sourcePath = $importSource; destinationPath = 'Assets/ManoTest/mano-import.txt'; overwrite = $false } 'overwrite' 'asset_import overwrite guard'
    $null = Step 'unity_asset_delete' @{ path = 'Assets/ManoTest/mano-import.txt'; permanent = $true }
    $assetListAfterDelete = Step 'unity_asset_list' @{ folder = 'Assets/ManoTest'; search = 'mano-import'; recursive = $true; maxResults = 20 }
    if (Join-Path $projectRoot 'Assets/ManoTest/mano-import.txt' | Test-Path) { throw 'asset_delete did not remove the imported file' }
    $null = StepError 'unity_asset_delete' @{ path = 'Assets/ManoTest' } 'FOLDER' 'asset_delete folder guard'

    # Assembly definition authoring, each mutation followed by a native compile wait.
    $asmdefPath = 'Assets/ManoAsmdef/ManoProbe.asmdef'
    $asmrefPath = 'Assets/ManoAsmref/ManoProbeRef.asmref'
    $null = Step 'unity_asmdef_create' @{
        path = $asmdefPath; name = 'ManoProbe'; rootNamespace = 'Mano.Probe'; references = @('UnityEngine.UI'); includePlatforms = @('Editor'); allowUnsafeCode = $false; autoReferenced = $true
    } 'ManoProbe'
    $null = Wait-Compiled
    $null = StepError 'unity_asmdef_create' @{ path = 'Assets/ManoPlatformGuard/InvalidPlatforms.asmdef'; name = 'InvalidPlatforms'; includePlatforms = @('Editor'); excludePlatforms = @('Android') } 'exclusive' 'asmdef_create platform-list exclusivity guard'
    if (Test-Path (Join-Path $projectRoot 'Assets/ManoPlatformGuard/InvalidPlatforms.asmdef')) { throw 'invalid asmdef was created' }
    $null = StepError 'unity_asmdef_create' @{ path = 'Assets/ManoAsmdef/Second.asmdef'; name = 'Second' } 'only one .asmdef or .asmref per folder' 'asmdef_create one-per-folder guard'
    if (Test-Path (Join-Path $projectRoot 'Assets/ManoAsmdef/Second.asmdef')) { throw 'second asmdef in the same folder was created' }
    $asmInfo = Step 'unity_asmdef_info' @{ path = $asmdefPath } 'UnityEngine.UI'
    $null = Step 'unity_asmdef_list' @{ folder = 'Assets'; includePackages = $false } 'ManoProbe'
    $addRefs = Step 'unity_asmdef_add_references' @{ path = $asmdefPath; references = @('Unity.TextMeshPro') } 'added'
    $addedRef = $null
    try { $addedRef = [string](($addRefs.FullText | ConvertFrom-Json).data.added[0]) } catch { }
    if ([string]::IsNullOrEmpty($addedRef)) { throw "asmdef_add_references did not return a resolved reference: $($addRefs.FullText)" }
    $assertions.Add([ordered]@{ label = "asmdef_add_references resolved Unity.TextMeshPro to $addedRef"; passed = $true })
    $null = Wait-Compiled
    $null = Step 'unity_asmdef_info' @{ path = $asmdefPath } $addedRef
    $null = Step 'unity_asmdef_remove_references' @{ path = $asmdefPath; references = @($addedRef) } $addedRef
    $null = Wait-Compiled
    $null = Step 'unity_asmdef_set_platforms' @{ path = $asmdefPath; includePlatforms = @('Editor') } 'Editor'
    $null = Wait-Compiled
    $null = StepError 'unity_asmdef_set_platforms' @{ path = $asmdefPath; includePlatforms = @('Editor'); excludePlatforms = @('Android') } 'exclusive' 'asmdef_set_platforms exclusivity guard'
    $null = Step 'unity_asmdef_info' @{ path = $asmdefPath } 'Editor'
    $null = Step 'unity_asmdef_update_settings' @{ path = $asmdefPath; rootNamespace = 'Mano.Probe.Tools'; allowUnsafeCode = $true; autoReferenced = $false } 'rootNamespace'
    $null = Wait-Compiled
    $null = Step 'unity_asmdef_info' @{ path = $asmdefPath } 'Mano.Probe.Tools'
    $null = StepError 'unity_asmdef_create_ref' @{ path = 'Assets/ManoAsmdef/SameFolder.asmref'; reference = 'ManoProbe' } 'only one .asmdef or .asmref per folder' 'asmdef_create_ref one-per-folder guard'
    if (Test-Path (Join-Path $projectRoot 'Assets/ManoAsmdef/SameFolder.asmref')) { throw 'asmref in the asmdef folder was created' }
    $null = Step 'unity_asmdef_create_ref' @{ path = $asmrefPath; reference = 'ManoProbe' } 'ManoProbe'
    $null = Wait-Compiled
    $null = Step 'unity_asmdef_list' @{ folder = 'Assets'; includePackages = $false } 'ManoProbe'
    if (!(Test-Path (Join-Path $projectRoot 'Assets/ManoAsmref/ManoProbeRef.asmref'))) { throw 'asmref file was not created' }
    $assertions.Add([ordered]@{ label = 'asmref file exists on disk'; passed = $true })

    # Undo history/clear and one more UndoLast against a known agent.
    $null = Step 'unity_undo_history' @{ count = 20; agentId = "$agent-undo" }
    $null = Step 'unity_gameobject_create' @{ name = 'UndoProbe'; primitiveType = 'Cube' } 'UndoProbe'
    $undoCall = Invoke-Cli @('call', 'unity_gameobject_create', '--project', $projectName, '--agent-id', "$agent-undo", '--args', '{"name":"UndoAgentProbe","primitiveType":"Cube"}', '--json')
    if ($undoCall.ExitCode -ne 0) { throw "undo-agent create failed: $($undoCall.Lines -join ' ')" }
    $null = Step 'unity_undo_last' @{ agentId = "$agent-undo" } 'UndoAgentProbe'
    $afterUndo = Step 'unity_scene_hierarchy' @{} 'DetailCube'
    if ($afterUndo.FullText.Contains('UndoAgentProbe')) { throw 'unity_undo_last did not remove UndoAgentProbe' }
    $assertions.Add([ordered]@{ label = 'undo_last removed UndoAgentProbe'; passed = $true })
    $null = Step 'unity_undo_history' @{ count = 20 }
    $null = Step 'unity_undo_clear' @{}
    $null = Step 'unity_scene_info' @{}

    $report = [ordered]@{
        schemaVersion = 1
        phase = 5
        status = 'pass'
        component = 'native-authoring-details-smoke'
        fixture = $projectName
        worker = $workerJson.worker
        steps = $steps
        assertions = $assertions
        notExecuted = @(
            'unity_selection_focus_scene_view requires a GUI SceneView; batch returned an error as expected.',
            'Prefab asset/variant family (18 tools) is covered by a separate smoke.',
            'Animation (25 tools) and UI (5 tools) families are covered by separate smokes.',
            'Script/asmdef delete/cleanup and package-present optional integrations are not part of this run.'
        )
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "Authoring details smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        # Give a failed run's unnamed dirty scene an explicit path and retry the
        # safe stop. Never force-kill a daemon-owned worker from the test driver.
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoDetailsCleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1
            phase = 5
            status = 'failed'
            component = 'native-authoring-details-smoke'
            fixture = $projectName
            error = "$failure"
            steps = $steps
            assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
