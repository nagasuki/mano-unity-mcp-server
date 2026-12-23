param(
    [string]$RustBinary = '',
    [switch]$Release
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'rust-env.ps1')
Set-Location (Split-Path $PSScriptRoot -Parent)

# Build the native binary plus the tiny fake Unity Hub fixture used by host-side
# parity tests. The fixture is a standalone package and never ships as a product.
$profile = if ($Release) { 'release' } else { 'debug' }
$cargoArgs = @('build', '-p', 'mano-cli')
if ($Release) { $cargoArgs += '--release' }
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw 'failed to build mano-cli' }
& cargo build --manifest-path tests/fixtures/fake-unity-hub/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw 'failed to build fake-unity-hub fixture' }

$binary = if ($RustBinary) { $RustBinary } else { Join-Path (Get-Location) "target\$profile\manou.exe" }
$fakeHub = Join-Path (Get-Location) 'tests\fixtures\fake-unity-hub\target\debug\fake-unity-hub.exe'
$report = Join-Path (Get-Location) 'docs\evidence\phase-2\differential-report.json'
New-Item -ItemType Directory -Force -Path (Split-Path $report -Parent) | Out-Null

& node tests/oracle/differential.mjs --rust-binary $binary --fake-hub $fakeHub --report $report
$code = $LASTEXITCODE
if ($code -ne 0) { throw "differential oracle tests failed with exit code $code" }
# Notify the capability matrix tooling that a fresh report exists.
node scripts/update-capability-matrix.mjs --differential $report
if ($LASTEXITCODE -ne 0) { throw 'failed to update capability matrix' }
