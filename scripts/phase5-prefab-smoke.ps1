param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-prefab-state'),
    [string]$Instance = 'p5prefab',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-prefab-smoke.json')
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
        if ($text.StartsWith('{')) {
            try { return $text | ConvertFrom-Json } catch { }
        }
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
    return [pscustomobject]@{
        Tool = $Tool; ExitCode = $result.ExitCode; IsError = [bool]$isError; FullText = $text; Raw = $raw; Parsed = $parsed
    }
}

function Add-Step {
    param($Entry, [string]$Label, [bool]$ExpectedError)
    $steps.Add([ordered]@{
        tool = $Entry.Tool; label = $Label; expectedError = $ExpectedError; isError = $Entry.IsError
        exitCode = $Entry.ExitCode; resultBytes = $Entry.FullText.Length
        preview = if ($Entry.FullText.Length -gt 200) { $Entry.FullText.Substring(0, 200) } else { $Entry.FullText }
    })
}

function Step {
    param([string]$Tool, [hashtable]$ToolArgs, [string]$ExpectText, [string]$Label = $Tool)
    $entry = Invoke-ToolRaw -Tool $Tool -ToolArgs $ToolArgs
    Add-Step -Entry $entry -Label $Label -ExpectedError $false
    if ($entry.IsError) { throw "$Label failed (exit $($entry.ExitCode)): $($entry.Raw)" }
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
    if (-not $entry.IsError) { throw "$Label unexpectedly succeeded: $($entry.FullText)" }
    if ($ExpectErrorText -and -not $entry.Raw.Contains($ExpectErrorText)) {
        throw "$Label did not contain expected error text '$ExpectErrorText': $($entry.Raw)"
    }
    Write-Output ("OK (error) {0}" -f $Label)
    return $entry
}

function RouteData {
    param($Entry)
    $json = $Entry.FullText | ConvertFrom-Json
    if ($null -ne $json.data) { return $json.data }
    return $json
}

function ComponentProperty {
    param($Entry, [string]$Name)
    $data = RouteData $Entry
    $properties = @($data.properties | Where-Object { $_.name -eq $Name })
    if ($properties.Count -eq 0) { throw "property '$Name' missing from $($Entry.Tool): $($Entry.FullText)" }
    return $properties[0].value
}

function Assert-True {
    param([bool]$Condition, [string]$Label)
    if (-not $Condition) { throw "assertion failed [$Label]" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}

function Assert-Number {
    param($Entry, [string]$PropertyName, [double]$Expected, [string]$Label)
    $value = ComponentProperty $Entry $PropertyName
    if ([math]::Abs([double]$value - $Expected) -gt 0.0001) { throw "assertion failed [$Label]: expected $Expected, got $value" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}

function OverrideForProperty {
    param($Entry, [string]$PropertyPath)
    $data = RouteData $Entry
    return @($data.propertyOverrides | Where-Object { $_.propertyPath -eq $PropertyPath })
}

function Assert-NoOverride {
    param($Entry, [string]$PropertyPath, [string]$Label)
    $matches = OverrideForProperty $Entry $PropertyPath
    Assert-True ($matches.Count -eq 0) $Label
}

function Wait-Compiled {
    for ($attempt = 0; $attempt -lt 75; $attempt++) {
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
    throw 'worker did not return to compiled/ready within 150 seconds'
}

$linkScriptContent = @'
using UnityEngine;

public class ManoPrefabLink : MonoBehaviour
{
    public GameObject target;
}
'@

try {
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    foreach ($relative in @('Assets\ManoPrefab', 'Assets\ManoPrefabScene.unity', 'Assets\ManoPrefabScene.unity.meta', 'Assets\ManoPrefabInstanceTests.unity', 'Assets\ManoPrefabInstanceTests.unity.meta', 'Assets\ManoPrefabCleanup.unity', 'Assets\ManoPrefabCleanup.unity.meta')) {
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

    # Build a base prefab from native scene objects. A tiny MonoBehaviour with a
    # visible GameObject reference lets reference wiring be verified through
    # prefab properties (rather than a hidden built-in joint property).
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_script_create' @{ path = 'Assets/ManoPrefab/ManoPrefabLink.cs'; content = $linkScriptContent; className = 'ManoPrefabLink'; overwrite = $true }
    $null = Wait-Compiled
    $null = Step 'unity_gameobject_create' @{ name = 'Base'; primitiveType = 'Empty' }
    $null = Step 'unity_gameobject_create' @{ name = 'Body'; primitiveType = 'Cube'; parent = 'Base' }
    $null = Step 'unity_gameobject_create' @{ name = 'Target'; primitiveType = 'Empty'; parent = 'Base'; position = @{ x = 2; y = 0; z = 0 } }
    $null = Step 'unity_component_add' @{ gameObjectPath = 'Base'; componentType = 'Light' }
    $null = Step 'unity_component_add' @{ gameObjectPath = 'Body'; componentType = 'Rigidbody' }
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoPrefabScene.unity'; overwrite = $true } 'ManoPrefabScene'
    $basePath = 'Assets/ManoPrefab/Base.prefab'
    $null = Step 'unity_asset_create_prefab' @{ gameObjectPath = 'Base'; savePath = $basePath } 'Base.prefab'

    # Asset-level prefab hierarchy/properties/component/gameobject/reference tools.
    $h = Step 'unity_prefab_get_hierarchy' @{ assetPath = $basePath; maxDepth = 10 } 'Body'
    Assert-True ($h.FullText.Contains('Light')) 'prefab hierarchy lists the root Light component'
    $props = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; componentType = 'Light' } 'm_Intensity'
    $baseIntensity0 = [double](ComponentProperty $props 'm_Intensity')
    $null = Step 'unity_prefab_set_property' @{ assetPath = $basePath; componentType = 'Light'; propertyName = 'm_Intensity'; value = 1.5 }
    $props = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; componentType = 'Light' }
    Assert-Number $props 'm_Intensity' 1.5 'prefab_set_property persisted m_Intensity=1.5 on base prefab'
    $null = StepError 'unity_prefab_set_property' @{ assetPath = $basePath; componentType = 'Light'; propertyName = 'm_DoesNotExist'; value = 1 } 'not found' 'prefab_set_property unknown-property guard'
    $null = Step 'unity_prefab_add_component' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'Rigidbody' }
    $null = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'Rigidbody' } 'm_Mass'
    $null = Step 'unity_prefab_remove_component' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'Rigidbody' }
    $null = StepError 'unity_prefab_get_properties' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'Rigidbody' } 'not found' 'prefab_remove_component verification'
    $null = Step 'unity_prefab_add_component' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink' }
    $null = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink' } 'target'
    $null = Step 'unity_prefab_set_reference' @{
        assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink'; propertyName = 'target'; referencePrefabPath = 'Body'
    } 'Body'
    $linkProps = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink' }
    $linkValue = ComponentProperty $linkProps 'target'
    Assert-True ($null -ne $linkValue -and ([string]$linkValue.name) -eq 'Body') 'prefab_set_reference wired ManoPrefabLink.target to Body'
    $null = Step 'unity_prefab_set_reference' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink'; propertyName = 'target'; clear = $true } 'cleared'
    $linkCleared = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink' }
    $linkClearedValue = ComponentProperty $linkCleared 'target'
    Assert-True ($null -eq $linkClearedValue) 'prefab_set_reference clear=true nulled the reference'
    $null = Step 'unity_prefab_remove_component' @{ assetPath = $basePath; prefabPath = 'Target'; componentType = 'ManoPrefabLink' }
    $null = Step 'unity_prefab_add_gameobject' @{ assetPath = $basePath; prefabPath = 'Body'; name = 'AddedCube'; primitiveType = 'Cube'; position = @{ x = 1; y = 0; z = 0 } }
    $afterAdd = Step 'unity_prefab_get_hierarchy' @{ assetPath = $basePath } 'AddedCube'
    $null = Step 'unity_prefab_remove_gameobject' @{ assetPath = $basePath; prefabPath = 'Body/AddedCube' }
    $afterRemove = Step 'unity_prefab_get_hierarchy' @{ assetPath = $basePath } 'Body'
    Assert-True (-not $afterRemove.FullText.Contains('AddedCube')) 'prefab_remove_gameobject removed the added child from Body'
    $null = StepError 'unity_prefab_remove_gameobject' @{ assetPath = $basePath; prefabPath = '' } 'root' 'prefab_remove_gameobject root guard'
    $assetInfo = Step 'unity_prefab_info' @{ assetPath = $basePath }
    $assetInfoData = RouteData $assetInfo
    Assert-True ($assetInfoData.isInstance -eq $false -and $assetInfoData.isVariant -eq $false) 'prefab_info identifies the base prefab asset'

    # Clear the scene so variant/asset tests do not collide with scene object names.
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }

    # Variant A: create/compare/apply/revert, then transfer to variant B.
    $variantA = 'Assets/ManoPrefab/VariantA.prefab'
    $variantB = 'Assets/ManoPrefab/VariantB.prefab'
    $null = Step 'unity_prefab_create_variant' @{ basePrefabPath = $basePath; variantPath = $variantA } 'VariantA'
    $null = StepError 'unity_prefab_create_variant' @{ basePrefabPath = $basePath; variantPath = $variantA; overwrite = $false } 'overwrite' 'prefab_create_variant overwrite guard'
    $baseVariantInfo = RouteData (Step 'unity_prefab_variant_info' @{ assetPath = $basePath })
    Assert-True ($baseVariantInfo.variantCount -ge 1 -and (@($baseVariantInfo.variants | ForEach-Object { $_.assetPath }) -contains $variantA)) 'prefab_variant_info lists VariantA under its base'
    $variantAInfo = RouteData (Step 'unity_prefab_variant_info' @{ assetPath = $variantA })
    Assert-True ($variantAInfo.isVariant -eq $true -and $variantAInfo.basePrefabPath -eq $basePath) 'prefab_variant_info reports VariantA base path'
    $compare0 = Step 'unity_prefab_compare_variant' @{ assetPath = $variantA }
    Assert-NoOverride $compare0 'm_Intensity' 'new VariantA has no m_Intensity override'
    $null = Step 'unity_prefab_set_property' @{ assetPath = $variantA; componentType = 'Light'; propertyName = 'm_Intensity'; value = 2.5 }
    $null = Step 'unity_prefab_get_properties' @{ assetPath = $variantA; componentType = 'Light' }
    $compare1 = Step 'unity_prefab_compare_variant' @{ assetPath = $variantA }
    Assert-True ((OverrideForProperty $compare1 'm_Intensity').Count -ge 1) 'prefab_compare_variant reports the VariantA m_Intensity override'
    $applyResult = RouteData (Step 'unity_prefab_apply_variant_override' @{ assetPath = $variantA; applyAll = $true })
    Assert-True ([int]$applyResult.appliedCount -ge 1) 'prefab_apply_variant_override applied at least one override'
    $baseAfterApply = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; componentType = 'Light' }
    Assert-Number $baseAfterApply 'm_Intensity' 2.5 'variant override applied to base m_Intensity=2.5'
    $compareAfterApply = Step 'unity_prefab_compare_variant' @{ assetPath = $variantA }
    Assert-NoOverride $compareAfterApply 'm_Intensity' 'applied variant no longer carries the m_Intensity override'
    $null = Step 'unity_prefab_set_property' @{ assetPath = $variantA; componentType = 'Light'; propertyName = 'm_Intensity'; value = 3.5 }
    $null = Step 'unity_prefab_get_properties' @{ assetPath = $variantA; componentType = 'Light' }
    $revertResult = RouteData (Step 'unity_prefab_revert_variant_override' @{ assetPath = $variantA; revertAll = $true })
    Assert-True ([int]$revertResult.revertedCount -ge 1) 'prefab_revert_variant_override reverted at least one override'
    $variantAAfterRevert = Step 'unity_prefab_get_properties' @{ assetPath = $variantA; componentType = 'Light' }
    Assert-Number $variantAAfterRevert 'm_Intensity' 2.5 'reverted VariantA matches base m_Intensity=2.5'
    $null = StepError 'unity_prefab_compare_variant' @{ assetPath = $basePath } 'not a variant' 'prefab_compare_variant rejects base prefab'
    $null = StepError 'unity_prefab_apply_variant_override' @{ assetPath = $basePath; applyAll = $true } 'not a variant' 'prefab_apply_variant_override rejects base prefab'
    $null = Step 'unity_prefab_create_variant' @{ basePrefabPath = $basePath; variantPath = $variantB } 'VariantB'
    $null = Step 'unity_prefab_set_property' @{ assetPath = $variantA; componentType = 'Light'; propertyName = 'm_Intensity'; value = 3.0 }
    $transferResult = RouteData (Step 'unity_prefab_transfer_variant_overrides' @{ sourceAssetPath = $variantA; targetAssetPath = $variantB })
    Assert-True ([int]$transferResult.transferredOverrides -ge 1) 'prefab_transfer_variant_overrides copied the m_Intensity override'
    $variantBProps = Step 'unity_prefab_get_properties' @{ assetPath = $variantB; componentType = 'Light' }
    Assert-Number $variantBProps 'm_Intensity' 3.0 'transferred override visible on VariantB m_Intensity=3.0'
    $null = StepError 'unity_prefab_transfer_variant_overrides' @{ sourceAssetPath = $variantA; targetAssetPath = $basePath } 'same base' 'prefab_transfer_variant_overrides rejects non-variant target'

    # Nested prefab: Nested contains an instance of Base; a variant override on the
    # nested child must propagate to the nested prefab base.
    $null = Step 'unity_gameobject_create' @{ name = 'NestedParent'; primitiveType = 'Empty' }
    $null = Step 'unity_asset_instantiate_prefab' @{ prefabPath = $basePath; name = 'NestedBase'; parent = 'NestedParent' }
    $nestedPath = 'Assets/ManoPrefab/Nested.prefab'
    $null = Step 'unity_asset_create_prefab' @{ gameObjectPath = 'NestedParent'; savePath = $nestedPath } 'Nested.prefab'
    $null = Step 'unity_prefab_get_hierarchy' @{ assetPath = $nestedPath } 'NestedBase'
    $nestedBefore = Step 'unity_prefab_get_properties' @{ assetPath = $nestedPath; prefabPath = 'NestedBase'; componentType = 'Light' }
    Assert-Number $nestedBefore 'm_Intensity' 2.5 'nested Base starts with the base m_Intensity=2.5'
    $nestedVariant = 'Assets/ManoPrefab/NestedVariant.prefab'
    $null = Step 'unity_prefab_create_variant' @{ basePrefabPath = $nestedPath; variantPath = $nestedVariant } 'NestedVariant'
    $null = Step 'unity_prefab_set_property' @{ assetPath = $nestedVariant; prefabPath = 'NestedBase'; componentType = 'Light'; propertyName = 'm_Intensity'; value = 4.25 }
    $nestedVariantProps = Step 'unity_prefab_get_properties' @{ assetPath = $nestedVariant; prefabPath = 'NestedBase'; componentType = 'Light' }
    Assert-Number $nestedVariantProps 'm_Intensity' 4.25 'nested variant override visible on NestedBase m_Intensity=4.25'
    $nestedCompare = Step 'unity_prefab_compare_variant' @{ assetPath = $nestedVariant }
    Assert-True ((OverrideForProperty $nestedCompare 'm_Intensity').Count -ge 1) 'prefab_compare_variant reports nested Base m_Intensity override'
    $nestedApply = RouteData (Step 'unity_prefab_apply_variant_override' @{ assetPath = $nestedVariant; applyAll = $true })
    Assert-True ([int]$nestedApply.appliedCount -ge 1) 'nested variant override applied to Nested prefab'
    $nestedAfter = Step 'unity_prefab_get_properties' @{ assetPath = $nestedPath; prefabPath = 'NestedBase'; componentType = 'Light' }
    Assert-Number $nestedAfter 'm_Intensity' 4.25 'nested prefab base received the override m_Intensity=4.25'
    $baseStill = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; componentType = 'Light' }
    Assert-Number $baseStill 'm_Intensity' 2.5 'outer Base prefab was not mutated by the nested override'

    # Scene-instance overrides: info, set, revert and apply; then unpack.
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_asset_instantiate_prefab' @{ prefabPath = $basePath; name = 'BaseInstance1'; position = @{ x = 0; y = 0; z = 0 } }
    $instanceInfo = RouteData (Step 'unity_prefab_info' @{ path = 'BaseInstance1' })
    Assert-True ($instanceInfo.isInstance -eq $true -and $instanceInfo.hasOverrides -eq $false) 'prefab_info identifies a clean scene instance'
    $null = Step 'unity_component_set_property' @{ gameObjectPath = 'BaseInstance1'; componentType = 'Light'; propertyName = 'm_Intensity'; value = 4.0 }
    $instanceInfo2 = RouteData (Step 'unity_prefab_info' @{ path = 'BaseInstance1' })
    Assert-True ($instanceInfo2.hasOverrides -eq $true) 'prefab_info reports scene instance overrides after editing'
    $null = Step 'unity_prefab_revert_overrides' @{ path = 'BaseInstance1' }
    $scenePropsReverted = Step 'unity_component_get_properties' @{ gameObjectPath = 'BaseInstance1'; componentType = 'Light' }
    Assert-Number $scenePropsReverted 'm_Intensity' 2.5 'prefab_revert_overrides restored instance m_Intensity=2.5'
    $null = Step 'unity_asset_instantiate_prefab' @{ prefabPath = $basePath; name = 'BaseInstance2'; position = @{ x = 3; y = 0; z = 0 } }
    $null = Step 'unity_component_set_property' @{ gameObjectPath = 'BaseInstance2'; componentType = 'Light'; propertyName = 'm_Intensity'; value = 6.0 }
    $null = Step 'unity_prefab_apply_overrides' @{ path = 'BaseInstance2' } 'appliedTo'
    $baseApplied = Step 'unity_prefab_get_properties' @{ assetPath = $basePath; componentType = 'Light' }
    Assert-Number $baseApplied 'm_Intensity' 6.0 'prefab_apply_overrides wrote m_Intensity=6.0 to the base prefab'
    $null = Step 'unity_asset_instantiate_prefab' @{ prefabPath = $basePath; name = 'UnpackInstance'; position = @{ x = 6; y = 0; z = 0 } }
    $null = Step 'unity_prefab_unpack' @{ path = 'UnpackInstance'; completely = $true } 'Completely'
    $null = StepError 'unity_prefab_info' @{ path = 'UnpackInstance' } 'not a prefab instance' 'prefab_unpack removes prefab instance identity'
    $null = Step 'unity_gameobject_info' @{ path = 'UnpackInstance' }

    # GameObject deletion (subtree and error case).
    $null = Step 'unity_gameobject_create' @{ name = 'DeleteParent'; primitiveType = 'Empty' }
    $null = Step 'unity_gameobject_create' @{ name = 'DeleteChild'; primitiveType = 'Cube'; parent = 'DeleteParent' }
    $null = Step 'unity_gameobject_delete' @{ path = 'DeleteParent' } 'DeleteParent'
    $afterDelete = Step 'unity_scene_hierarchy' @{} 'BaseInstance1'
    Assert-True (-not $afterDelete.FullText.Contains('DeleteParent')) 'unity_gameobject_delete removed the parent subtree'
    $null = StepError 'unity_gameobject_info' @{ path = 'DeleteParent' } 'not found' 'deleted GameObject is no longer addressable'
    $null = StepError 'unity_gameobject_delete' @{ path = 'DoesNotExist' } 'not found' 'unity_gameobject_delete missing-object guard'
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoPrefabInstanceTests.unity'; overwrite = $true } 'ManoPrefabInstanceTests'

    $report = [ordered]@{
        schemaVersion = 1; phase = 5; status = 'pass'; component = 'native-prefab-smoke'
        fixture = $projectName; worker = $workerJson.worker
        initialBaseIntensity = $baseIntensity0
        steps = $steps; assertions = $assertions
        notExecuted = @(
            'ProBuilder shared-runtime-mesh force guard for unity_gameobject_delete was not reproduced (no ProBuilder package in this fixture).',
            'Variant-of-variant nested override matrices beyond the one nested Base case were not exhausted.',
            'GUI-mode prefab interaction and asset-version-control prompts are not covered.'
        )
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "Prefab smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoPrefabCleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1; phase = 5; status = 'failed'; component = 'native-prefab-smoke'
            fixture = $projectName; error = "$failure"; steps = $steps; assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
