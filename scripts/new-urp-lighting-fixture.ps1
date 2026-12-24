param(
    [Parameter(Mandatory = $true)][string]$BaseFixturePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [switch]$Force
)
$ErrorActionPreference = 'Stop'

# Creates a disposable copy of an imported Unity fixture and enables URP 17.6.0
# (bundled with Unity 6000.6.0f1). First launch resolves built-in URP/ShaderGraph
# packages and reimports; allow a long startup budget, for example:
#   $env:MANO_WORKER_STARTUP_TIMEOUT_MS = '1800000'
# The lighting verification scene/assets were authored through Unity APIs and
# the MCP lighting tools; this script only prepares the URP fixture shell.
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
$manifest.dependencies | Add-Member -NotePropertyName 'com.unity.render-pipelines.universal' -NotePropertyValue '17.6.0' -Force
$manifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

Write-Host "Prepared URP lighting fixture at $destination"
Write-Host 'Added package: com.unity.render-pipelines.universal 17.6.0'
Write-Host 'First worker launch can take several minutes for URP package resolution/import:'
Write-Host '  $env:MANO_WORKER_STARTUP_TIMEOUT_MS = "1800000"'
Write-Host '  manou project add --path <destination> --json'
Write-Host '  manou worker start --project <project-name> --policy warm --json'
