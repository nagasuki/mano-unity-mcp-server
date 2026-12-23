# Verifies the native binary's basic CLI/MCP surfaces with a PATH that contains
# no Node.js/npm installation. Run after `cargo build --release`.
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$binary = Join-Path $repo 'target\release\manou.exe'
if (!(Test-Path -LiteralPath $binary)) { throw "release binary not built: $binary" }

# The MinGW build may carry runtime DLLs next to the executable. Copy them into
# a temp directory together with the exe, and expose only Windows system dirs.
$dir = Join-Path $env:TEMP ("manou-no-node-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $dir | Out-Null
try {
    Copy-Item -LiteralPath $binary -Destination $dir
    $dllNames = @('libgcc_s_seh-1.dll', 'libwinpthread-1.dll')
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    # The GNU target runtime DLLs normally live beside the toolchain's rust-lld.
    $toolchain = Join-Path $env:USERPROFILE '.rustup\toolchains\1.95.0-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin'
    foreach ($dll in $dllNames) {
        $candidate = Join-Path $toolchain $dll
        if (Test-Path -LiteralPath $candidate) { Copy-Item -LiteralPath $candidate -Destination $dir }
    }
    $oldPath = $env:PATH
    try {
        $env:PATH = "$dir;$env:SystemRoot\System32;$env:SystemRoot"
        if (Get-Command node -ErrorAction SilentlyContinue) { throw 'node is still reachable on the restricted PATH' }
        $listOutput = & (Join-Path $dir 'manou.exe') tools list --all --json
        if ($LASTEXITCODE -ne 0) { throw "tools list failed: $LASTEXITCODE" }
        $list = $listOutput | ConvertFrom-Json
        if ($list.count -ne 349) { throw "expected 349 tools, got $($list.count)" }
        Write-Host "No-Node smoke passed: $($list.count) declared tools listed."
    } finally {
        $env:PATH = $oldPath
    }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}
