param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\phase5-authoring-state'),
    [string]$Instance = 'p5test',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\phase5-authoring-smoke.json')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$projectName = [System.IO.Path]::GetFileName($projectRoot)
New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
$env:MANO_SUPERVISOR_DIR = $stateRoot
$env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
$env:MANO_SUPERVISOR_INSTANCE = $Instance
$env:MANO_IDLE_CHECK_MS = '1000'
$env:MANO_WORKER_IDLE_MS = '120000'
$agent = 'phase5-authoring'

function Invoke-Cli {
    param([string[]]$Arguments)
    $output = & $Exe @Arguments 2>&1
    $exit = $LASTEXITCODE
    return [pscustomobject]@{ ExitCode = $exit; Lines = @($output) }
}

function Invoke-Tool {
    param([string]$Tool, [hashtable]$ToolArgs)
    $json = ($ToolArgs | ConvertTo-Json -Compress -Depth 20)
    $result = Invoke-Cli @('call', $Tool, '--project', $projectName, '--agent-id', $agent, '--args', $json, '--json')
    $raw = ($result.Lines -join "`n").Trim()
    $parsed = $null
    try { $parsed = $raw | ConvertFrom-Json } catch { }
    $isError = $null -eq $parsed -or $parsed.isError -ne $false -or $result.ExitCode -ne 0
    $text = ''
    if ($parsed -and $parsed.content) {
        $first = @($parsed.content | Where-Object { $_.type -eq 'text' } | Select-Object -First 1)
        if ($first.Count -gt 0) { $text = [string]$first[0].text }
    }
    $entry = [pscustomobject]@{
        Tool = $Tool
        ExitCode = $result.ExitCode
        IsError = [bool]$isError
        ResultBytes = $text.Length
        Preview = if ($text.Length -gt 240) { $text.Substring(0, 240) } else { $text }
        FullText = $text
    }
    if ($isError) {
        throw "authoring smoke failed at $Tool (exit $($result.ExitCode)): $text $raw"
    }
    return $entry
}

$results = [System.Collections.Generic.List[object]]::new()
function Step {
    param([string]$Tool, [hashtable]$ToolArgs)
    $entry = Invoke-Tool -Tool $Tool -ToolArgs $ToolArgs
    $results.Add([ordered]@{
        tool = $entry.Tool
        exitCode = $entry.ExitCode
        isError = $entry.IsError
        resultBytes = $entry.ResultBytes
        preview = $entry.Preview
    })
    Write-Output ("OK {0} ({1} bytes)" -f $Tool, $entry.ResultBytes)
}

# Clean start if an old isolated daemon exists.
$null = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
$added = Invoke-Cli @('project', 'add', '--path', $projectRoot, '--json')
if ($added.ExitCode -ne 0) { throw "project add failed: $($added.Lines -join ' ')" }
$daemonStart = Invoke-Cli @('daemon', 'start', '--json')
if ($daemonStart.ExitCode -ne 0) { throw "daemon start failed: $($daemonStart.Lines -join ' ')" }
$workerStart = Invoke-Cli @('worker', 'start', '--project', $projectName, '--json')
if ($workerStart.ExitCode -ne 0) { throw "worker start failed: $($workerStart.Lines -join ' ')" }

Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
Step 'unity_gameobject_create' @{ name = 'AuthoringCube'; primitiveType = 'Cube'; position = @{ x = 1; y = 2; z = 3 } }
Step 'unity_gameobject_create' @{ name = 'ChildSphere'; primitiveType = 'Sphere'; parent = 'AuthoringCube'; position = @{ x = 0; y = 1; z = 0 } }
Step 'unity_gameobject_info' @{ path = 'AuthoringCube/ChildSphere' }
Step 'unity_gameobject_set_transform' @{
    path = 'AuthoringCube/ChildSphere'
    position = @{ x = 2; y = 3; z = 4 }
    rotation = @{ x = 0; y = 45; z = 0 }
    scale = @{ x = 2; y = 2; z = 2 }
}
Step 'unity_gameobject_set_active' @{ path = 'AuthoringCube/ChildSphere'; active = $false }
Step 'unity_gameobject_duplicate' @{ path = 'AuthoringCube'; newName = 'AuthoringCubeCopy' }
Step 'unity_gameobject_reparent' @{ path = 'AuthoringCubeCopy'; newParent = 'AuthoringCube'; worldPositionStays = $false }
Step 'unity_taglayer_set_tag' @{ path = 'AuthoringCube'; tag = 'Player' }
Step 'unity_component_add' @{ gameObjectPath = 'AuthoringCube'; componentType = 'BoxCollider' }
Step 'unity_component_get_properties' @{ gameObjectPath = 'AuthoringCube'; componentType = 'BoxCollider' }
Step 'unity_component_set_property' @{ gameObjectPath = 'AuthoringCube'; componentType = 'BoxCollider'; propertyName = 'm_IsTrigger'; value = $true }
Step 'unity_asset_create_prefab' @{ gameObjectPath = 'AuthoringCube'; savePath = 'Assets/AuthoringCube.prefab' }
Step 'unity_asset_instantiate_prefab' @{ prefabPath = 'Assets/AuthoringCube.prefab'; name = 'AuthoringCubeInstance'; position = @{ x = 5; y = 0; z = 0 } }
Step 'unity_search_by_name' @{ name = 'AuthoringCube'; includeInactive = $true; limit = 20 }
Step 'unity_selection_set' @{ path = 'AuthoringCube' }
Step 'unity_selection_get' @{}
Step 'unity_scene_save' @{ path = 'Assets/AuthoringSmoke.unity'; overwrite = $true }
Step 'unity_scene_new' @{ discardUnsavedChanges = $true }
Step 'unity_scene_open' @{ path = 'Assets/AuthoringSmoke.unity'; discardUnsavedChanges = $true }
$hierarchy = Invoke-Tool -Tool 'unity_scene_hierarchy' -ToolArgs @{}
$results.Add([ordered]@{
    tool = $hierarchy.Tool
    exitCode = $hierarchy.ExitCode
    isError = $hierarchy.IsError
    resultBytes = $hierarchy.ResultBytes
    preview = $hierarchy.Preview
})

$prefabFile = Join-Path $projectRoot 'Assets\AuthoringCube.prefab'
$sceneFile = Join-Path $projectRoot 'Assets\AuthoringSmoke.unity'
$report = [ordered]@{
    schemaVersion = 1
    phase = 5
    fixture = $projectName
    worker = ($workerStart.Lines -join "`n") | ConvertFrom-Json
    steps = $results
    assertions = [ordered]@{
        prefabFileExists = (Test-Path $prefabFile)
        sceneFileExists = (Test-Path $sceneFile)
        reopenedHierarchyContains = @{
            AuthoringCube = ($hierarchy.FullText -match 'AuthoringCube')
            ChildSphere = ($hierarchy.FullText -match 'ChildSphere')
            AuthoringCubeCopy = ($hierarchy.FullText -match 'AuthoringCubeCopy')
            AuthoringCubeInstance = ($hierarchy.FullText -match 'AuthoringCubeInstance')
        }
    }
}
$report | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $ReportPath -Encoding UTF8

$stop = Invoke-Cli @('daemon', 'stop', '--discard-unsaved', '--json')
if ($stop.ExitCode -ne 0) { throw "daemon stop failed: $($stop.Lines -join ' ')" }
Write-Output "Authoring smoke completed: $ReportPath"
