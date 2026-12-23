param(
    [switch]$SkipRelease
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'rust-env.ps1')
Set-Location (Split-Path $PSScriptRoot -Parent)

function Invoke-Cargo([string[]]$Arguments) {
    Write-Host "`n>>> cargo $($Arguments -join ' ')"
    & cargo @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "cargo $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

Invoke-Cargo @('fmt', '--all', '--', '--check')
Invoke-Cargo @('clippy', '--workspace', '--all-targets', '--all-features', '--', '-D', 'warnings')
Invoke-Cargo @('test', '--workspace', '--all-features')
if (-not $SkipRelease) {
    Invoke-Cargo @('build', '--workspace', '--release')
}
Write-Host "`nAll Rust checks passed."
