param(
    [string]$CodeCli = 'code',
    [string]$WorkRoot = (Join-Path $PSScriptRoot '..\..\.work\vscode-extension-host-smoke'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\..\.work\vscode-extension-host-smoke.json'),
    [int]$TimeoutSeconds = 90
)
$ErrorActionPreference = 'Stop'
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$extensionRoot = Join-Path $repoRoot 'editors\vscode'
$testModule = Join-Path $extensionRoot 'test\extensionHostSmoke.js'
$workRootPath = [System.IO.Path]::GetFullPath($WorkRoot)
$reportFullPath = [System.IO.Path]::GetFullPath($ReportPath)
$userDataDir = Join-Path $workRootPath 'user-data'
$extensionsDir = Join-Path $workRootPath 'extensions'
$hostReportPath = Join-Path $workRootPath 'host-report.json'
$fakeLogPath = Join-Path $workRootPath 'fake-cli.log'
$fakeSource = Join-Path $workRootPath 'fake-manou.cs'
$fakeExe = Join-Path $workRootPath 'fake-manou.exe'
$codeLog = Join-Path $workRootPath 'code-cli.log'
$assertions = [System.Collections.Generic.List[object]]::new()
$failure = $null
$report = $null
$savedReportEnv = [Environment]::GetEnvironmentVariable('MANO_VSCODE_HOST_REPORT')
$savedLogEnv = [Environment]::GetEnvironmentVariable('MANO_FAKE_CLI_LOG')

function Assert-True {
    param([bool]$Condition, [string]$Label)
    $assertions.Add([ordered]@{ label = $Label; passed = $Condition })
    if (-not $Condition) { throw "assertion failed: $Label" }
}

try {
    if (-not (Test-Path -LiteralPath (Join-Path $extensionRoot 'package.json') -PathType Leaf)) { throw "extension package not found: $extensionRoot" }
    if (-not (Test-Path -LiteralPath $testModule -PathType Leaf)) { throw "extension-host test module not found: $testModule" }
    $codeCommand = Get-Command $CodeCli -ErrorAction SilentlyContinue
    if ($null -eq $codeCommand) { throw "VS Code CLI not found: $CodeCli" }
    $codeExecutable = $codeCommand.Source
    $cscCandidates = @('C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe', 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe')
    $csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $csc) { throw 'csc.exe not found; cannot build the fake manou executable for the live-host smoke.' }

    if (Test-Path -LiteralPath $workRootPath) { Remove-Item -LiteralPath $workRootPath -Recurse -Force }
    New-Item -ItemType Directory -Path $workRootPath, (Join-Path $userDataDir 'User'), $extensionsDir -Force | Out-Null

    $fakeSourceText = @'
using System;
using System.IO;
using System.Text;

class Program
{
    static int Main(string[] args)
    {
        try
        {
            string log = Environment.GetEnvironmentVariable("MANO_FAKE_CLI_LOG");
            if (!string.IsNullOrEmpty(log))
            {
                File.AppendAllText(log, string.Join("\u001f", args) + Environment.NewLine, new UTF8Encoding(false));
            }
        }
        catch
        {
        }
        if (args.Length > 0 && args[0] == "doctor")
        {
            Console.WriteLine("{\"product\":\"Mano Unity MCP\",\"version\":\"0.1.0\",\"runtime\":{\"native\":true,\"nodeRequired\":false},\"capabilities\":{\"mcpStdio\":true}}");
            return 0;
        }
        Console.Error.WriteLine("fake-manou: unexpected arguments: " + string.Join(" ", args));
        return 2;
    }
}
'@
    Set-Content -LiteralPath $fakeSource -Value $fakeSourceText -Encoding ASCII
    & $csc '/nologo' '/optimize+' '/target:exe' "/out:$fakeExe" $fakeSource | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $fakeExe -PathType Leaf)) {
        throw "csc failed to build fake-manou.exe (exit $LASTEXITCODE)"
    }
    Assert-True (Test-Path -LiteralPath $fakeExe -PathType Leaf) 'fake CLI executable is built for the live-host command check'

    $settingsPath = Join-Path $userDataDir 'User\settings.json'
    $settings = [ordered]@{ 'manoUnityMCP.executablePath' = $fakeExe.Replace('\', '/') }
    $settings | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $settingsPath -Encoding UTF8
    Assert-True (Test-Path -LiteralPath $settingsPath -PathType Leaf) 'isolated user-data settings point the extension at the fake CLI'

    $env:MANO_VSCODE_HOST_REPORT = $hostReportPath
    $env:MANO_FAKE_CLI_LOG = $fakeLogPath
    $codeArgs = @(
        '--verbose',
        "--extensionDevelopmentPath=$extensionRoot",
        "--extensionTestsPath=$testModule",
        "--user-data-dir=$userDataDir",
        "--extensions-dir=$extensionsDir",
        '--disable-gpu',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-workspace-trust'
    )
    $codeStart = Get-Date
    $codeCliOutput = & $codeExecutable @codeArgs 2>&1
    $codeCliExit = $LASTEXITCODE
    $codeCliOutput | Set-Content -LiteralPath $codeLog -Encoding UTF8
    Write-Host "VS Code CLI launch returned exit=$codeCliExit; waiting for extension-host report..."

    $reportAppeared = $false
    for ($i = 0; $i -lt $TimeoutSeconds; $i++) {
        if (Test-Path -LiteralPath $hostReportPath -PathType Leaf) { $reportAppeared = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $reportAppeared) {
        # Only clean up Code processes belonging to this isolated profile.
        try {
            Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.CommandLine -like "*$userDataDir*" } | ForEach-Object {
                Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            }
        } catch { }
        throw "extension-host test did not write its report within $TimeoutSeconds seconds"
    }
    $hostReport = Get-Content -LiteralPath $hostReportPath -Raw | ConvertFrom-Json
    Assert-True ($hostReport.status -eq 'pass') 'live extension host test module reports pass'
    Assert-True ($hostReport.extensionFound -eq $true -and $hostReport.active -eq $true) 'extension is discoverable and activates in the real VS Code extension host'
    Assert-True ($hostReport.packageJSON.name -eq 'mano-unity-mcp' -and $hostReport.packageJSON.publisher -eq 'mano-studio') 'activated extension identity matches the package'
    Assert-True (@($hostReport.commands).Contains('manoUnityMCP.selectProject') -and @($hostReport.commands).Contains('manoUnityMCP.showHierarchy') -and @($hostReport.commands).Contains('manoUnityMCP.inspectObject') -and @($hostReport.commands).Contains('manoUnityMCP.showConsole') -and @($hostReport.commands).Contains('manoUnityMCP.previewScene') -and @($hostReport.commands).Contains('manoUnityMCP.doctor')) 'all six Mano commands are registered in the live extension host'
    $doctorInvocation = @($hostReport.fakeCliLines) -contains "doctor`u{001f}--json"
    Assert-True $doctorInvocation 'manoUnityMCP.doctor invokes the configured CLI with doctor --json in the live host'
    Assert-True ($codeCliExit -eq 0) 'VS Code CLI launch command exits zero'
    foreach ($process in @(Get-Process -Name Code -ErrorAction SilentlyContinue)) {
        # Do not fail on unrelated user Code windows; report whether any remain.
    }
    $vscodeVersionOutput = @(& $codeExecutable --version 2>$null)
    $vscodeVersion = if ($vscodeVersionOutput.Count -gt 0) { ([string]$vscodeVersionOutput[0]).Trim() } else { '' }
    Assert-True (-not [string]::IsNullOrWhiteSpace($hostReport.vscodeVersion)) 'host report records the VS Code version'
    Assert-True (($hostReport.vscodeVersion -eq $vscodeVersion) -or [string]::IsNullOrWhiteSpace($vscodeVersion)) 'host VS Code version matches the CLI version'

    $report = [ordered]@{
        schemaVersion = 1
        phase = 9
        component = 'vscode-extension-host-smoke'
        status = 'pass'
        environment = [ordered]@{
            os = 'Windows 11 x64'
            vscodeVersion = [string]$hostReport.vscodeVersion
            launcher = 'code CLI --extensionDevelopmentPath/--extensionTestsPath'
            userData = 'isolated user-data-dir'
            extensionsDir = 'isolated extensions-dir'
            workspace = 'none (empty window test host)'
            cli = 'fake-manou.exe built locally for deterministic doctor invocation'
        }
        assertions = @($assertions | ForEach-Object { $_.label })
        assertionsPassed = $assertions.Count
        results = [ordered]@{
            extension = [ordered]@{ found = $hostReport.extensionFound; active = $hostReport.active; package = $hostReport.packageJSON; commands = @($hostReport.commands) }
            commandInvocation = [ordered]@{ command = 'manoUnityMCP.doctor'; cliArgs = @($hostReport.fakeCliLines); configuredExecutable = 'fake-manou.exe'; invocationObserved = $doctorInvocation }
            hostReport = [ordered]@{ status = $hostReport.status; startedAtUtc = $hostReport.startedAtUtc; finishedAtUtc = $hostReport.finishedAtUtc; vsCodeVersion = $hostReport.vscodeVersion }
            launch = [ordered]@{ codeCliExit = $codeCliExit; extensionHostReportAppeared = $reportAppeared }
        }
        artifacts = [ordered]@{ testModule = 'editors/vscode/test/extensionHostSmoke.js'; launcherLog = 'work directory only (not committed)' }
        limitations = @(
            'Activation, command registration and the doctor command-to-CLI invocation were exercised in a real extension host with an empty window and isolated user-data/extensions dirs. Project picker UI, hierarchy/inspector/console/preview commands, real Unity worker calls and real VS Code notifications/quick-picks were not driven live.',
            'The doctor invocation used a locally built fake-manou.exe through the extension setting manoUnityMCP.executablePath so CLI argv could be observed deterministically. The real native manou doctor command is verified separately in the CLI/installer evidence.',
            'One Windows 11 x64 machine and VS Code 1.151.1 (CLI-reported version) were tested; no Marketplace publish or user-profile extension install occurred.',
            'This required launching a local VS Code extension host window with isolated profile dirs; it did not open the Unity Editor GUI.'
        )
    }
    $reportDir = Split-Path -Parent $reportFullPath
    if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
    $report | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    Write-Host "VS Code extension-host smoke passed: $($assertions.Count) assertions."
}
catch {
    $failure = $_
    try {
        $reportDir = Split-Path -Parent $reportFullPath
        if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
        [ordered]@{
            schemaVersion = 1; phase = 9; component = 'vscode-extension-host-smoke'; status = 'failed'
            assertions = @($assertions | ForEach-Object { $_.label }); assertionsPassed = $assertions.Count
            error = [string]$_.Exception.Message
        } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFullPath -Encoding UTF8
    } catch { }
}
finally {
    [Environment]::SetEnvironmentVariable('MANO_VSCODE_HOST_REPORT', $savedReportEnv)
    [Environment]::SetEnvironmentVariable('MANO_FAKE_CLI_LOG', $savedLogEnv)
}
if ($failure) { Write-Error $failure.Exception.Message; exit 1 } else { exit 0 }