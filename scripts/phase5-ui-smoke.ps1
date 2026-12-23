param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-ui-state'),
    [string]$Instance = 'p5ui',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-ui-smoke.json')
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
function ComponentProperty {
    param($Entry, [string]$Name)
    $data = RouteData $Entry
    $properties = @($data.properties | Where-Object { $_.name -eq $Name })
    if ($properties.Count -eq 0) { throw "property '$Name' missing from $($Entry.Tool): $($Entry.FullText)" }
    return $properties[0].value
}
function UIInfo {
    param($Entry)
    return RouteData $Entry
}

try {
    $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if (Test-Path $stateRoot) { Remove-Item -Recurse -Force $stateRoot }
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    foreach ($relative in @('Assets\ManoUIScene.unity', 'Assets\ManoUIScene.unity.meta', 'Assets\ManoUICleanup.unity', 'Assets\ManoUICleanup.unity.meta')) {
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
    $canvas = Step 'unity_ui_create_canvas' @{ name = 'HudCanvas'; renderMode = 'overlay' } 'HudCanvas'
    $null = Step 'unity_ui_create_canvas' @{ name = 'CameraCanvas'; renderMode = 'camera' } 'CameraCanvas'
    $null = Step 'unity_ui_create_canvas' @{ name = 'WorldCanvas'; renderMode = 'world' } 'WorldSpace'
    # Unity's Canvas.renderMode getter reports Overlay for a ScreenSpaceCamera
    # canvas without a worldCamera, even though the serialized mode is correct.
    # Verify the serialized Canvas component, not just the route summary.
    $cameraCanvasProps = Step 'unity_component_get_properties' @{ gameObjectPath = 'CameraCanvas'; componentType = 'Canvas' }
    Assert-True ((ComponentProperty $cameraCanvasProps 'm_RenderMode') -eq 'Screen Space - Camera') 'CameraCanvas serialized m_RenderMode is Screen Space - Camera'
    $null = Step 'unity_ui_info' @{} 'canvasCount'
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoUIScene.unity'; overwrite = $true } 'ManoUIScene'

    $null = Step 'unity_ui_create_element' @{ type = 'panel'; name = 'Panel'; parent = 'HudCanvas'; anchoredPosition = @{ x = 0; y = 0 }; sizeDelta = @{ x = 400; y = 300 } } 'Panel'
    $null = Step 'unity_ui_create_element' @{ type = 'text'; name = 'Title'; parent = 'Panel'; anchoredPosition = @{ x = 0; y = 100 }; sizeDelta = @{ x = 300; y = 40 } } 'Title'
    $null = Step 'unity_ui_create_element' @{ type = 'image'; name = 'Icon'; parent = 'Panel'; anchoredPosition = @{ x = 50; y = 0 }; sizeDelta = @{ x = 64; y = 64 } } 'Icon'
    $null = Step 'unity_ui_create_element' @{ type = 'button'; name = 'PlayButton'; parent = 'Panel'; label = 'Play'; anchoredPosition = @{ x = 0; y = -80 }; sizeDelta = @{ x = 160; y = 40 } } 'PlayButton'
    $null = Step 'unity_ui_create_element' @{ type = 'slider'; name = 'VolumeSlider'; parent = 'Panel'; anchoredPosition = @{ x = 0; y = -140 }; sizeDelta = @{ x = 200; y = 30 } } 'VolumeSlider'
    $null = Step 'unity_ui_create_element' @{ type = 'toggle'; name = 'MuteToggle'; parent = 'Panel'; anchoredPosition = @{ x = 0; y = -190 }; sizeDelta = @{ x = 120; y = 30 } } 'MuteToggle'
    $null = Step 'unity_ui_create_element' @{ type = 'inputfield'; name = 'NameInput'; parent = 'Panel'; anchoredPosition = @{ x = 0; y = -240 }; sizeDelta = @{ x = 220; y = 30 } } 'NameInput'
    $null = StepError 'unity_ui_create_element' @{ type = 'not-a-widget'; name = 'Bad'; parent = 'Panel' } 'Unknown UI type' 'ui_create_element unknown-type guard'

    $uiInfo = UIInfo (Step 'unity_ui_info' @{})
    Assert-True ($uiInfo.canvasCount -eq 3) 'ui_info reports all three canvases'
    $hud = @($uiInfo.canvases | Where-Object { $_.name -eq 'HudCanvas' })[0]
    Assert-True ($null -ne $hud -and $hud.renderMode -eq 'ScreenSpaceOverlay' -and $hud.uiElementCount -ge 7) 'HudCanvas has overlay mode and seven UI descendants'
    Assert-True ($uiInfo.totalButtons -ge 1 -and $uiInfo.totalImages -ge 4 -and $uiInfo.totalTexts -ge 4) 'ui_info counts buttons, images and texts'

    $setText = Step 'unity_ui_set_text' @{
        path = 'HudCanvas/Panel/Title'; text = 'Hello Mano'; fontSize = 32; color = @{ r = 1; g = 0; b = 0; a = 1 }; alignment = 'upperleft'
    } 'Hello Mano'
    $textData = RouteData $setText
    Assert-True ($textData.fontSize -eq 32 -and $textData.alignment -eq 'UpperLeft') 'ui_set_text updated fontSize and alignment'
    $titleProps = Step 'unity_component_get_properties' @{ gameObjectPath = 'HudCanvas/Panel/Title'; componentType = 'Text' }
    Assert-True ((ComponentProperty $titleProps 'm_Text') -eq 'Hello Mano') 'ui_set_text persisted on the native Text component'

    $setImage = Step 'unity_ui_set_image' @{
        path = 'HudCanvas/Panel/Icon'; color = @{ r = 0; g = 1; b = 0; a = 1 }; imageType = 'sliced'; raycastTarget = $false
    } 'Sliced'
    $imageData = RouteData $setImage
    Assert-True ($imageData.hasSprite -eq $false -and $imageData.imageType -eq 'Sliced') 'ui_set_image applied imageType without inventing a sprite'
    $imageProps = Step 'unity_component_get_properties' @{ gameObjectPath = 'HudCanvas/Panel/Icon'; componentType = 'Image' }
    $imageColor = ComponentProperty $imageProps 'm_Color'
    $raycast = ComponentProperty $imageProps 'm_RaycastTarget'
    Assert-True ([math]::Abs([double]$imageColor.g - 1) -lt 0.0001 -and [math]::Abs([double]$imageColor.r) -lt 0.0001 -and $raycast -eq $false) 'ui_set_image color and raycastTarget persisted natively'

    $buttonLabel = Step 'unity_component_get_properties' @{ gameObjectPath = 'HudCanvas/Panel/PlayButton/Text'; componentType = 'Text' }
    Assert-True ((ComponentProperty $buttonLabel 'm_Text') -eq 'Play') 'button label child was created with the requested text'

    # Save/reopen persistence of the authored Canvas and UI tree.
    $null = Step 'unity_scene_save' @{ path = 'Assets/ManoUIScene.unity'; overwrite = $true } 'ManoUIScene'
    $null = Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
    $null = Step 'unity_scene_open' @{ path = 'Assets/ManoUIScene.unity'; discardUnsavedChanges = $true } 'ManoUIScene'
    $uiAfter = UIInfo (Step 'unity_ui_info' @{})
    $hudAfter = @($uiAfter.canvases | Where-Object { $_.name -eq 'HudCanvas' })[0]
    Assert-True ($uiAfter.canvasCount -eq 3 -and $hudAfter.uiElementCount -ge 7) 'UI canvas tree persisted through save/reopen'
    $titleAfter = Step 'unity_component_get_properties' @{ gameObjectPath = 'HudCanvas/Panel/Title'; componentType = 'Text' }
    Assert-True ((ComponentProperty $titleAfter 'm_Text') -eq 'Hello Mano') 'UI text value persisted through save/reopen'

    $report = [ordered]@{
        schemaVersion = 1; phase = 5; status = 'pass'; component = 'native-ui-authoring-smoke'
        fixture = $projectName; worker = $workerJson.worker
        steps = $steps; assertions = $assertions
        knownQuirks = @(
            'ui_create_canvas(renderMode=camera) writes Canvas m_RenderMode=1 (Screen Space - Camera) but Unity canvas.renderMode returns ScreenSpaceOverlay until a worldCamera is assigned; the native component property and ui_info summary can disagree. Verified through component_get_properties in this smoke.'
        )
        notExecuted = @(
            'TMP/UI Toolkit rendering, layout, mask, sorting, sprite atlas and responsive previews are Phase-6 preview work, not covered by this authoring smoke.',
            'Sprite assignment on UI Image was not tested (no Sprite asset in this fixture).',
            'A Canvas render camera was not assigned for the ScreenSpaceCamera canvas.'
        )
    }
    $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
    Write-Output "UI smoke completed: $ReportPath"
}
catch {
    $failure = $_
    Write-Error $failure
}
finally {
    $stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    if ($stop.ExitCode -ne 0) {
        $cleanupArgs = Join-Path $stateRoot 'cleanup-args.json'
        '{"path":"Assets/ManoUICleanup.unity","overwrite":true}' | Set-Content -LiteralPath $cleanupArgs -Encoding UTF8
        $null = Invoke-Cli @('call', 'unity_scene_save', '--project', $projectName, '--args-file', $cleanupArgs, '--json')
        $null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
    }
    if ($failure) {
        $report = [ordered]@{
            schemaVersion = 1; phase = 5; status = 'failed'; component = 'native-ui-authoring-smoke'
            fixture = $projectName; error = "$failure"; steps = $steps; assertions = $assertions
        }
        $report | ConvertTo-Json -Depth 25 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
        throw $failure
    }
}
