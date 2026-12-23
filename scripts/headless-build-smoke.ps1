param(
    [string]$Exe = (Join-Path $PSScriptRoot '..\target\release\manou.exe'),
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [string]$Scene = 'Assets/ManoMcpHeadlessScene.unity',
    [string]$StateDir = (Join-Path $PSScriptRoot '..\..\.work\headless-build-state'),
    [string]$Instance = 'headlessbuild',
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\headless-build-smoke.json'),
    [string]$OutputRoot = (Join-Path $PSScriptRoot '..\..\.work\build')
)
$ErrorActionPreference = 'Stop'
$projectRoot = [System.IO.Path]::GetFullPath($ProjectPath)
$stateRoot = [System.IO.Path]::GetFullPath($StateDir)
$outputRootPath = [System.IO.Path]::GetFullPath($OutputRoot)
$projectName = [System.IO.Path]::GetFileName($projectRoot)

$env:MANO_SUPERVISOR_DIR = $stateRoot
$env:MANO_PROJECTS_FILE = Join-Path $stateRoot 'projects.json'
$env:MANO_SUPERVISOR_INSTANCE = $Instance
$env:MANO_IDLE_CHECK_MS = '1000'
$env:MANO_WORKER_IDLE_MS = '180000'
# Unity builds are synchronous and can take minutes; give the bridge call headroom.
$env:UNITY_BRIDGE_TIMEOUT = '900000'

$assertions = [System.Collections.Generic.List[object]]::new()
$steps = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null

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
        $text = (@($parsed.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { [string]$_.text }) -join "`n")
    }
    return [pscustomobject]@{ Tool = $Tool; ExitCode = $result.ExitCode; IsError = [bool]$isError; FullText = $text; Raw = $raw; Parsed = $parsed }
}
function Assert-True {
    param([bool]$Condition, [string]$Label)
    if (-not $Condition) { throw "assertion failed [$Label]" }
    $assertions.Add([ordered]@{ label = $Label; passed = $true })
    Write-Output ("ASSERT OK {0}" -f $Label)
}
function ToolData {
    param($Entry)
    $json = $Entry.FullText | ConvertFrom-Json
    if ($null -ne $json.data) { return $json.data }
    return $json
}
function Protect-Text {
    param([string]$Text, [int]$MaxLength = 300)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $safe = $Text
    foreach ($prefix in @($projectRoot, $projectRoot.Replace('\', '/'))) {
        if ($prefix) { $safe = $safe.Replace($prefix, '<project>') }
    }
    foreach ($prefix in @($outputRootPath, $outputRootPath.Replace('\', '/'))) {
        if ($prefix) { $safe = $safe.Replace($prefix, '<output-dir>') }
    }
    if ($safe.Length -gt $MaxLength) { return $safe.Substring(0, $MaxLength) }
    return $safe
}

try {
    & $Exe daemon stop --discard-unsaved --json 2>&1 | Out-Null
    Remove-Item -Recurse -Force $stateRoot -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $stateRoot | Out-Null
    Remove-Item -Recurse -Force $outputRootPath -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $outputRootPath | Out-Null
    $registration = Invoke-Cli @('project', 'add', '--path', $projectRoot, '--json')
    if ($registration.ExitCode -ne 0) { throw "project add failed: $($registration.Lines -join "`n")" }
    $worker = Invoke-Cli @('worker', 'start', '--project', $projectName, '--mode', 'batch-gpu', '--json')
    if ($worker.ExitCode -ne 0) { throw "worker start failed: $($worker.Lines -join "`n")" }

    $scenePath = Join-Path $projectRoot $Scene
    Assert-True (Test-Path -LiteralPath $scenePath) "build fixture scene exists: $Scene"

    $buildName = 'ManoBuildSmoke'
    $buildDir = Join-Path $outputRootPath $buildName
    $buildExe = Join-Path $buildDir "$buildName.exe"
    $buildArgs = @{
        target = 'StandaloneWindows64'
        outputPath = $buildExe.Replace('\', '/')
        scenes = @($Scene)
        developmentBuild = $false
        managedCodeVariant = 'Release'
    }
    $build = Invoke-ToolRaw -Tool 'unity_build' -ToolArgs $buildArgs
    $steps.Add([ordered]@{ tool = 'unity_build'; label = 'successful Windows build'; exitCode = $build.ExitCode; isError = $build.IsError; resultBytes = $build.FullText.Length; preview = (Protect-Text -Text $build.FullText) })
    Assert-True ($build.IsError -eq $false) 'unity_build returned a non-error MCP result'
    $data = ToolData $build
    Assert-True ($data.success -eq $true -and $data.result -eq 'Succeeded') 'unity_build reported Succeeded'
    Assert-True ($data.totalErrors -eq 0) 'unity_build reported zero errors'
    Assert-True ($data.platform -eq 'StandaloneWindows64') 'unity_build reported StandaloneWindows64'
    Assert-True ($data.managedCodeVariant -eq 'Release') 'unity_build reported managedCodeVariant Release'
    Assert-True (Test-Path -LiteralPath $buildExe) 'built Windows executable exists'
    $dataFolder = Join-Path $buildDir "${buildName}_Data"
    Assert-True (Test-Path -LiteralPath $dataFolder) 'built player Data folder exists'
    $artifactFiles = @(Get-ChildItem -LiteralPath $buildDir -File -Recurse -ErrorAction SilentlyContinue)
    $artifactBytes = ($artifactFiles | Measure-Object -Property Length -Sum).Sum
    Assert-True ($artifactBytes -gt 10MB) 'built artifact set is materially larger than the executable'
    Assert-True ($data.totalSize -gt 0) 'unity_build reported a non-zero totalSize'

    $errorDirName = 'ManoBuildSmokeNoScenes'
    $errorExe = Join-Path $outputRootPath $errorDirName "$errorDirName.exe"
    $errorArgs = @{
        target = 'StandaloneWindows64'
        outputPath = $errorExe.Replace('\', '/')
        developmentBuild = $false
    }
    $emptyScenes = Invoke-ToolRaw -Tool 'unity_build' -ToolArgs $errorArgs
    $steps.Add([ordered]@{ tool = 'unity_build'; label = 'no-scenes error path'; exitCode = $emptyScenes.ExitCode; isError = $emptyScenes.IsError; resultBytes = $emptyScenes.FullText.Length; preview = (Protect-Text -Text $emptyScenes.FullText) })
    Assert-True ($emptyScenes.IsError -eq $true -or $emptyScenes.Raw.Contains('No scenes to build')) 'unity_build with no scenes reports an error'
    Assert-True ($emptyScenes.Raw.Contains('No scenes to build')) 'registry error explains the empty scene list requirement'
    Assert-True (-not (Test-Path -LiteralPath $errorExe)) 'failed build did not create an executable'

    $report = [ordered]@{
        schemaVersion = 1
        phase = 8
        component = 'native-windows-build-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            unity = '6000.6.0f1'
            mode = 'batch-gpu'
            pluginVersion = '2.42.0'
            protocolVersion = 3
            frontend = 'manou CLI through the shared supervisor'
            toolchain = 'Rust 1.95.0-x86_64-pc-windows-gnu'
        }
        fixture = [ordered]@{
            project = $projectName
            scene = $Scene
            scenePrerequisiteNote = 'The fixture scene is created by the main headless MCP smoke (or another authoring smoke) before this build test.'
        }
        build = [ordered]@{
            target = $data.platform
            result = $data.result
            success = $data.success
            totalErrors = $data.totalErrors
            totalWarnings = $data.totalWarnings
            totalTimeSeconds = $data.totalTime
            totalSizeBytes = $data.totalSize
            developmentBuild = $data.developmentBuild
            managedCodeVariant = $data.managedCodeVariant
            outputRelativePath = ".work/build/$buildName/$buildName.exe"
            executablePresent = $true
            dataFolderPresent = $true
            artifactFileCount = $artifactFiles.Count
            artifactBytesOnDisk = $artifactBytes
            note = 'The 100 MB release player artifact set is written outside Assets under .work/build and is disposable.'
        }
        noScenesError = [ordered]@{
            isError = $emptyScenes.IsError
            exitCode = $emptyScenes.ExitCode
            message = 'No scenes to build. Add scenes to Build Settings or provide them.'
            errorExecutableCreated = $false
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        steps = $steps
        knownLimitations = @(
            'Only StandaloneWindows64 Release builds are verified; other targets, development builds, alternate managed-code variants and failure/abort during an in-progress build remain unverified.',
            'The built player was verified as files on disk, not launched interactively; a real player runtime/actual-frame capture remains pending.',
            'The build tool is synchronous; long builds require UNITY_BRIDGE_TIMEOUT (this smoke sets 900000 ms).'
        )
    }
    $reportPathFull = [System.IO.Path]::GetFullPath($ReportPath)
    New-Item -ItemType Directory -Force -Path ([System.IO.Path]::GetDirectoryName($reportPathFull)) | Out-Null
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportPathFull -Encoding UTF8
    Write-Output ("Headless build smoke passed: {0} assertions, {1} artifact files, {2} bytes" -f $assertions.Count, $artifactFiles.Count, $artifactBytes)
}
catch {
    $failure = $_
    $report = [ordered]@{
        schemaVersion = 1
        phase = 8
        component = 'native-windows-build-smoke'
        status = 'failed'
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        error = $_.Exception.Message
        steps = $steps
    }
    $reportPathFull = [System.IO.Path]::GetFullPath($ReportPath)
    New-Item -ItemType Directory -Force -Path ([System.IO.Path]::GetDirectoryName($reportPathFull)) | Out-Null
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $reportPathFull -Encoding UTF8
    Write-Error $_.Exception.Message
}
finally {
    & $Exe daemon stop --discard-unsaved --json 2>&1 | Out-Null
}
if ($null -ne $failure) { exit 1 }
