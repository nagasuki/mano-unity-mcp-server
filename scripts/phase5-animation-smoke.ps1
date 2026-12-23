param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-animation-state'),
    [string]$Instance = 'p5anim',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-animation-smoke.json')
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
    return [pscustomobject]@{ Tool = $Tool; ExitCode = $result.ExitCode; IsError = [bool]$isError; FullText = $text; Raw = $raw; Parsed = $parsed }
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

function Assert-ContainsText {
    param([string]$Text, [string]$Needle, [string]$Label)
    if (-not $Text.Contains($Needle)) { throw "assertion failed [$Label]: missing '$Needle'" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}

try {
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    foreach ($relative in @('Assets\ManoAnim', 'Assets\ManoAnimScene.unity', 'Assets\ManoAnimScene.unity.meta', 'Assets\ManoAnimCleanup.unity', 'Assets\ManoAnimCleanup.unity.meta')) {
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

    # A scene object for assigning the controller and a saved scene path for cleanup.
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_gameobject_create' @{ name = 'AnimatorObject'; primitiveType = 'Empty' }
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoAnimScene.unity'; overwrite = $true } 'ManoAnimScene'

    $controller = 'Assets/ManoAnim/ManoController.controller'
    $clipA = 'Assets/ManoAnim/ManoClip.anim'
    $clipB = 'Assets/ManoAnim/ManoClipB.anim'

    # Controller and parameters.
    $null = Step 'unity_animation_create_controller' @{ path = $controller } 'ManoController'
    $null = StepError 'unity_animation_create_controller' @{ path = $controller; overwrite = $false } 'overwrite' 'animation_create_controller overwrite guard'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    Assert-True ($ctrl.layerCount -eq 1 -and $ctrl.parameterCount -eq 0) 'new controller has one base layer and no parameters'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'Speed'; parameterType = 'Float'; defaultValue = 1.5 } 'Speed'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'IsRunning'; parameterType = 'Bool'; defaultValue = $true } 'IsRunning'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'Mode'; parameterType = 'Int'; defaultValue = 2 } 'Mode'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'Go'; parameterType = 'Trigger' } 'Go'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'Blend'; parameterType = 'Float'; defaultValue = 0.5 } 'Blend'
    $null = Step 'unity_animation_add_parameter' @{ controllerPath = $controller; parameterName = 'TempParam'; parameterType = 'Float'; defaultValue = 7 } 'TempParam'
    $null = Step 'unity_animation_remove_parameter' @{ controllerPath = $controller; parameterName = 'TempParam' } 'TempParam'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    Assert-True ($ctrl.parameterCount -eq 5) 'controller has five parameters after add/remove'
    $pSpeed = @($ctrl.parameters | Where-Object { $_.name -eq 'Speed' })[0]
    $pRunning = @($ctrl.parameters | Where-Object { $_.name -eq 'IsRunning' })[0]
    $pMode = @($ctrl.parameters | Where-Object { $_.name -eq 'Mode' })[0]
    $pGo = @($ctrl.parameters | Where-Object { $_.name -eq 'Go' })[0]
    Assert-Number $pSpeed.defaultValue 1.5 'Float parameter default retained'
    Assert-True ($pRunning.defaultValue -eq $true) 'Bool parameter default retained'
    Assert-True ($pMode.defaultValue -eq 2) 'Int parameter default retained'
    Assert-True ($pGo.type -eq 'Trigger') 'Trigger parameter type retained'
    $null = StepError 'unity_animation_remove_parameter' @{ controllerPath = $controller; parameterName = 'MissingParam' } 'not found' 'animation_remove_parameter missing guard'

    # Layers.
    $null = Step 'unity_animation_add_layer' @{ controllerPath = $controller; layerName = 'UpperBody'; weight = 0.5 } 'UpperBody'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    $layer1 = @($ctrl.layers | Where-Object { $_.name -eq 'UpperBody' })[0]
    Assert-True ($ctrl.layerCount -eq 2 -and [math]::Abs([double]$layer1.weight - 0.5) -lt 0.0001) 'UpperBody layer exists with weight 0.5'
    $null = Step 'unity_animation_add_layer' @{ controllerPath = $controller; layerName = 'TempLayer'; weight = 0.25 } 'TempLayer'
    $null = Step 'unity_animation_remove_layer' @{ controllerPath = $controller; layerIndex = 2 } 'TempLayer'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    Assert-True ($ctrl.layerCount -eq 2) 'temporary layer removed, two layers remain'
    $null = StepError 'unity_animation_remove_layer' @{ controllerPath = $controller; layerIndex = 0 } 'base layer' 'animation_remove_layer base-layer guard'

    # Clips, settings, curves and events.
    $null = Step 'unity_animation_create_clip' @{ path = $clipA; loop = $true; frameRate = 30 } 'ManoClip'
    $null = StepError 'unity_animation_create_clip' @{ path = $clipA; overwrite = $false } 'overwrite' 'animation_create_clip overwrite guard'
    $null = Step 'unity_animation_create_clip' @{ path = $clipB; loop = $true; frameRate = 30 } 'ManoClipB'
    $null = Step 'unity_animation_clip_info' @{ path = $clipA } 'ManoClip'
    $null = Step 'unity_animation_set_clip_settings' @{ clipPath = $clipA; loopTime = $true; loopBlend = $true; startTime = 0; stopTime = 1; frameRate = 60 } 'loopTime'
    $clipInfo = RouteData (Step 'unity_animation_clip_info' @{ path = $clipA })
    Assert-True ($clipInfo.isLooping -eq $true -and [math]::Abs([double]$clipInfo.frameRate - 60) -lt 0.0001) 'clip_settings persisted loopTime and frameRate=60'

    $null = Step 'unity_animation_add_keyframe' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform'; time = 0; value = 0 }
    $null = Step 'unity_animation_add_keyframe' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform'; time = 1; value = 10 }
    $curveInfo = RouteData (Step 'unity_animation_get_curve_keyframes' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform' })
    Assert-True ($curveInfo.keyframeCount -eq 2) 'two Transform keyframes were added'
    $null = Step 'unity_animation_remove_keyframe' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform'; keyframeIndex = 1 } 'remainingKeyframes'
    $curveInfo = RouteData (Step 'unity_animation_get_curve_keyframes' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform' })
    Assert-True ($curveInfo.keyframeCount -eq 1) 'remove_keyframe left one keyframe'
    $null = Step 'unity_animation_set_clip_curve' @{
        clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; type = 'Transform'
        keyframes = @(@{ time = 0; value = 0 }, @{ time = 0.5; value = 5 }, @{ time = 1; value = 10 })
    } 'keyframeCount'
    $curveInfo = RouteData (Step 'unity_animation_get_curve_keyframes' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform' })
    Assert-True ($curveInfo.keyframeCount -eq 3) 'set_clip_curve wrote three keyframes'
    $null = Step 'unity_animation_remove_curve' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform' } 'removedCount'
    $null = StepError 'unity_animation_get_curve_keyframes' @{ clipPath = $clipA; relativePath = ''; propertyName = 'm_LocalPosition.x'; typeName = 'Transform' } 'Curve not found' 'removed curve is gone'

    $null = Step 'unity_animation_add_event' @{ clipPath = $clipA; functionName = 'Footstep'; time = 0.5; stringParameter = 'left'; intParameter = 3; floatParameter = 0.25 } 'Footstep'
    $eventsInfo = RouteData (Step 'unity_animation_get_events' @{ clipPath = $clipA })
    Assert-True ($eventsInfo.eventCount -eq 1 -and $eventsInfo.events[0].functionName -eq 'Footstep' -and $eventsInfo.events[0].stringParameter -eq 'left') 'animation event parameters persisted'
    $null = Step 'unity_animation_add_event' @{ clipPath = $clipA; functionName = 'Jump'; time = 0.75 } 'Jump'
    $eventsInfo = RouteData (Step 'unity_animation_get_events' @{ clipPath = $clipA })
    Assert-True ($eventsInfo.eventCount -eq 2) 'second animation event added'
    $null = Step 'unity_animation_remove_event' @{ clipPath = $clipA; eventIndex = 0 } 'Footstep'
    $eventsInfo = RouteData (Step 'unity_animation_get_events' @{ clipPath = $clipA })
    Assert-True ($eventsInfo.eventCount -eq 1 -and $eventsInfo.events[0].functionName -eq 'Jump') 'remove_event left Jump'
    $null = Step 'unity_animation_remove_event' @{ clipPath = $clipA; eventIndex = 0 } 'Jump'
    $null = Step 'unity_animation_get_events' @{ clipPath = $clipA } 'eventCount'

    $null = Step 'unity_animation_set_object_reference_curve' @{
        clipPath = $clipA; relativePath = ''; propertyName = 'm_Controller'; type = 'Animator'
        keyframes = @(@{ time = 0; assetPath = $controller }, @{ time = 0.5; assetPath = $controller })
    } 'keyframeCount'
    $clipInfo = RouteData (Step 'unity_animation_clip_info' @{ path = $clipA })
    Assert-True ($clipInfo.objectReferenceCurveCount -eq 1 -and $clipInfo.objectReferenceCurves[0].keyframes[0].value -eq 'ManoController') 'object-reference curve persisted in the clip'

    # States, transitions and blend tree.
    $null = Step 'unity_animation_add_state' @{ controllerPath = $controller; stateName = 'Idle'; isDefault = $true } 'Idle'
    $null = Step 'unity_animation_add_state' @{ controllerPath = $controller; stateName = 'Walk'; clipPath = $clipA; speed = 1.25 } 'Walk'
    $null = Step 'unity_animation_add_state' @{ controllerPath = $controller; stateName = 'TempState'; isDefault = $false } 'TempState'
    $null = Step 'unity_animation_remove_state' @{ controllerPath = $controller; stateName = 'TempState' } 'TempState'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    $stateNames = @($ctrl.layers[0].states | ForEach-Object { $_.name })
    Assert-True (($stateNames -contains 'Idle') -and ($stateNames -contains 'Walk') -and ($stateNames -notcontains 'TempState')) 'state add/remove persisted Idle and Walk only'
    $walk = @($ctrl.layers[0].states | Where-Object { $_.name -eq 'Walk' })[0]
    Assert-True ($walk.motion -eq 'ManoClip' -and [math]::Abs([double]$walk.speed - 1.25) -lt 0.0001) 'Walk state has clip and speed 1.25'

    $null = Step 'unity_animation_add_transition' @{
        controllerPath = $controller; sourceState = 'Idle'; destinationState = 'Walk'; hasExitTime = $true; exitTime = 0.9; duration = 0.2
        conditions = @(@{ parameter = 'IsRunning'; mode = 'If' })
    } 'conditionCount'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    $idle = @($ctrl.layers[0].states | Where-Object { $_.name -eq 'Idle' })[0]
    Assert-True ($idle.transitionCount -eq 1) 'Idle -> Walk transition added'
    $null = Step 'unity_animation_add_transition' @{
        controllerPath = $controller; destinationState = 'Walk'; fromAnyState = $true; duration = 0.1
        conditions = @(@{ parameter = 'Speed'; mode = 'Greater'; threshold = 0.5 })
    } 'AnyState'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    Assert-True ($ctrl.layers[0].anyStateTransitionCount -eq 1) 'AnyState -> Walk transition added'
    $null = Step 'unity_animation_remove_transition' @{ controllerPath = $controller; fromAnyState = $true; destinationState = 'Walk' } 'AnyState'
    $null = Step 'unity_animation_remove_transition' @{ controllerPath = $controller; sourceState = 'Idle'; destinationState = 'Walk' } 'Walk'
    $ctrl = RouteData (Step 'unity_animation_controller_info' @{ path = $controller })
    $idle = @($ctrl.layers[0].states | Where-Object { $_.name -eq 'Idle' })[0]
    Assert-True ($ctrl.layers[0].anyStateTransitionCount -eq 0 -and $idle.transitionCount -eq 0) 'transitions removed from controller'

    $null = Step 'unity_animation_create_blend_tree' @{
        controllerPath = $controller; blendTreeName = 'Locomotion'; layerIndex = 0; blendType = 'Simple1D'; blendParameter = 'Blend'
        motions = @(@{ clipPath = $clipA; threshold = 0.25 }, @{ clipPath = $clipB; threshold = 0.75 })
    } 'Locomotion'
    $tree = RouteData (Step 'unity_animation_get_blend_tree' @{ controllerPath = $controller; stateName = 'Locomotion'; layerIndex = 0 })
    $thresholds = @($tree.children | ForEach-Object { [double]$_.threshold })
    Assert-True ($tree.blendType -eq 'Simple1D' -and $tree.childCount -eq 2) 'blend tree has two children and Simple1D type'
    Assert-True (($thresholds -contains 0.25) -and ($thresholds -contains 0.75)) 'blend tree thresholds persisted'
    $null = StepError 'unity_animation_get_blend_tree' @{ controllerPath = $controller; stateName = 'Idle'; layerIndex = 0 } 'does not contain a blend tree' 'get_blend_tree rejects a plain state'

    # Assign the controller to a live scene GameObject and read it back.
    $null = Step 'unity_animation_assign_controller' @{ path = 'AnimatorObject'; controllerPath = $controller } 'ManoController'
    $animatorProps = Step 'unity_component_get_properties' @{ gameObjectPath = 'AnimatorObject'; componentType = 'Animator' }
    $animatorData = RouteData $animatorProps
    $controllerProp = @($animatorData.properties | Where-Object { $_.name -eq 'm_Controller' })[0]
    Assert-True ($null -ne $controllerProp -and $controllerProp.value.name -eq 'ManoController') 'assigned controller is visible on Animator.m_Controller'
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoAnimScene.unity'; overwrite = $true } 'ManoAnimScene'

    $report = [ordered]@{
        schemaVersion = 1; phase = 5; status = 'pass'; component = 'native-animation-smoke'
        fixture = $projectName; worker = $workerJson.worker
        steps = $steps; assertions = $assertions
        notExecuted = @(
            'Blend tree 2D/direct types and nested blend trees are not exhausted in this run.',
            'Animation events with object-reference curves over sliced sprite sub-assets are not covered (no sprite asset in this fixture).',
            'Animation Play Mode/runtime playback is outside this Phase-5 asset-editing smoke.'
        )
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "Animation smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoAnimCleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1; phase = 5; status = 'failed'; component = 'native-animation-smoke'
            fixture = $projectName; error = "$failure"; steps = $steps; assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
