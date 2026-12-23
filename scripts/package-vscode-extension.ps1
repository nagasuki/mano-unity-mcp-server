param(
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\dist'),
    [string]$ExtensionDir = (Join-Path $PSScriptRoot '..\editors\vscode')
)
$ErrorActionPreference = 'Stop'
$extensionRoot = [System.IO.Path]::GetFullPath($ExtensionDir)
$outputRoot = [System.IO.Path]::GetFullPath($OutputDir)
$package = Get-Content -LiteralPath (Join-Path $extensionRoot 'package.json') -Raw | ConvertFrom-Json
$version = [string]$package.version
$artifactName = "$($package.name)-$version.vsix"
$artifactPath = Join-Path $outputRoot $artifactName

if (-not (Get-Command npx -ErrorAction SilentlyContinue)) {
    throw 'npx was not found. The extension packaging step is developer-only and needs Node.js/npm; the packaged extension itself has no npm dependencies.'
}
if (-not (Test-Path -LiteralPath $outputRoot)) {
    New-Item -ItemType Directory -Path $outputRoot -Force | Out-Null
}
if (Test-Path -LiteralPath $artifactPath) {
    Remove-Item -LiteralPath $artifactPath -Force
}

Push-Location $extensionRoot
try {
    & npx --yes '@vscode/vsce' package --allow-missing-repository --out $artifactPath
    if ($LASTEXITCODE -ne 0) {
        throw "vsce package failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

if (-not (Test-Path -LiteralPath $artifactPath -PathType Leaf)) {
    throw "vsce did not produce $artifactPath"
}
$hash = (Get-FileHash -LiteralPath $artifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "Packaged $artifactName ($((Get-Item -LiteralPath $artifactPath).Length) bytes, sha256 $hash)."
Write-Host "Artifact: $artifactPath"
