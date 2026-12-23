param(
    [Parameter(Mandatory = $true)][string]$BaseFixturePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [switch]$Force
)
$ErrorActionPreference = 'Stop'

# Creates a disposable copy of an already-imported Unity test fixture and adds
# optional packages that were validated with Mano Unity MCP. Shader Graph is
# pulled in by ProBuilder as a dependency. The first worker launch must resolve
# packages and reimport; allow time, e.g.:
#   $env:MANO_WORKER_STARTUP_TIMEOUT_MS = '1200000'
$source = [System.IO.Path]::GetFullPath($BaseFixturePath)
$destination = [System.IO.Path]::GetFullPath($DestinationPath)
if (-not (Test-Path -LiteralPath $source -PathType Container)) {
    throw "Base fixture not found: $source"
}
if ($source -eq $destination) {
    throw 'Base fixture and destination must differ.'
}
if (Test-Path -LiteralPath $destination) {
    if (-not $Force) {
        throw "Destination already exists: $destination (use -Force to replace it)"
    }
    Remove-Item -LiteralPath $destination -Recurse -Force
}
New-Item -ItemType Directory -Path $destination -Force | Out-Null
& robocopy $source $destination /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy failed with exit code $LASTEXITCODE"
}

$manifestPath = Join-Path $destination 'Packages\manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Copied fixture has no Packages/manifest.json: $manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$packages = [ordered]@{
    'com.unity.probuilder' = '6.1.4'
    'com.unity.inputsystem' = '1.20.2'
    'com.unity.memoryprofiler' = '1.2.2'
    'com.unity.multiplayer.playmode' = '3.0.0'
}
foreach ($name in $packages.Keys) {
    $manifest.dependencies | Add-Member -NotePropertyName $name -NotePropertyValue $packages[$name] -Force
}
$manifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

Write-Host "Prepared optional-packages fixture at $destination"
Write-Host 'Packages added (first worker launch resolves/imports them; this can take several minutes):'
foreach ($name in $packages.Keys) {
    Write-Host "  $name $($packages[$name])"
}
Write-Host 'Run with an extended startup budget, for example:'
Write-Host '  $env:MANO_WORKER_STARTUP_TIMEOUT_MS = "1200000"'
Write-Host '  manou project add --path <destination> --json'
Write-Host '  manou worker start --project <project-name> --policy warm --json'
