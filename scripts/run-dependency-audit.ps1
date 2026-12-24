param(
    [Parameter(Mandatory = $true)][string]$CargoAuditExe,
    [string]$RepoRoot = (Join-Path $PSScriptRoot '..'),
    [string]$ReportPath = (Join-Path $PSScriptRoot '..\docs\evidence\phase-10\dependency-audit.json')
)
$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath($RepoRoot)
$auditExe = [System.IO.Path]::GetFullPath($CargoAuditExe)
$reportFull = [System.IO.Path]::GetFullPath($ReportPath)
if (-not (Test-Path -LiteralPath $auditExe -PathType Leaf)) { throw "cargo-audit executable not found: $auditExe" }
if (-not (Test-Path -LiteralPath (Join-Path $root 'Cargo.lock') -PathType Leaf)) { throw "Cargo.lock not found under $root" }
$version = ((& $auditExe --version 2>&1 | Out-String).Trim())
$tempJson = Join-Path ([System.IO.Path]::GetTempPath()) ("mano-cargo-audit-{0}.json" -f [guid]::NewGuid().ToString('N'))
try {
    Push-Location $root
    try {
        $raw = & $auditExe audit --json 2>$null
        $auditExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    $auditText = ($raw | ForEach-Object { [string]$_ }) -join "`n"
    Set-Content -LiteralPath $tempJson -Value $auditText -Encoding UTF8
    $parsed = $auditText | ConvertFrom-Json -DateKind String
    $found = $parsed.vulnerabilities.found -eq $true
    $count = [int]$parsed.vulnerabilities.count
    $warnings = $parsed.warnings
    $warningCategories = @()
    if ($warnings) { $warningCategories = @($warnings.PSObject.Properties.Name | Where-Object { $_ }) }
    $warningCount = $warningCategories.Count
    $status = if ($auditExit -eq 0 -and -not $found) { 'pass' } else { 'fail' }
    $evidence = [ordered]@{
        schemaVersion = 1
        phase = 10
        component = 'dependency-audit'
        status = $status
        generatedAtUtc = [DateTime]::UtcNow.ToString('o')
        environment = [ordered]@{
            os = 'Windows 11 x64'
            tool = $version
            rustc = '1.95.0'
            lockfile = 'Cargo.lock (Rust workspace)'
        }
        command = 'cargo-audit audit --json'
        audit = [ordered]@{
            exitCode = $auditExit
            dependencyCount = [int]$parsed.lockfile.'dependency-count'
            vulnerabilitiesFound = $found
            vulnerabilityCount = $count
            warningCount = $warningCount
            advisoryDatabase = [ordered]@{
                advisoryCount = [int]$parsed.database.'advisory-count'
                lastCommit = [string]$parsed.database.'last-commit'
                lastUpdated = [string]$parsed.database.'last-updated'
            }
        }
        scope = @(
            'All Rust workspace dependencies resolved in Cargo.lock (production, dev and optional feature dependencies).',
            'Target filters were empty, so all target architectures/OS advisories apply; informational warnings (unmaintained/unsound/notice) were enabled.'
        )
        limitations = @(
            'Rust workspace only: the pinned Node oracle npm dependencies, VS Code extension/vsce tooling, Unity packages and OS/toolchain components were not audited here.',
            'cargo-audit 0.23.0 was run from a local disposable tool install under .work; the RustSec advisory database is a snapshot fetched at run time. No continuous monitoring or SBOM/license scan is included.',
            'Only Windows 11 x64 and the current lockfile were checked; other platforms are unverified.'
        )
    }
    $evidence.audit.warningCategories = $warningCategories
    $reportDir = Split-Path -Parent $reportFull
    if (-not (Test-Path -LiteralPath $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
    $evidence | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $reportFull -Encoding UTF8
    Write-Host "Dependency audit $($status): $count vulnerabilities, dependencyCount=$([int]$parsed.lockfile.'dependency-count'), warnings=$warningCount"
    if ($status -ne 'pass') { exit 1 }
}
finally {
    Remove-Item -LiteralPath $tempJson -Force -ErrorAction SilentlyContinue
}