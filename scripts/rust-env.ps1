# Dot-source this file before running cargo on the Windows development host:
#   . .\scripts\rust-env.ps1
# It selects the pinned GNU Rust toolchain and puts the rust-mingw/GNU linker
# helpers plus a local WinLibs MinGW-w64 binutils directory on PATH. The MSVC
# linker was not installed on the Phase-1 host, so the GNU ABI is used for
# reproducible native builds. Do not copy machine-specific paths into Cargo.

param(
    [string]$Toolchain = '1.95.0-x86_64-pc-windows-gnu'
)

$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $env:USERPROFILE '.rustup' }
$toolchainRoot = Join-Path $rustupHome "toolchains\$Toolchain"
$targetBin = Join-Path $toolchainRoot 'lib\rustlib\x86_64-pc-windows-gnu\bin'
$selfContained = Join-Path $targetBin 'self-contained'
$paths = New-Object System.Collections.Generic.List[string]

# Locate a full MinGW-w64 binutils/GCC set first. The rustup rust-mingw helper
# directory is intentionally smaller than a full GCC (for example it lacks the
# UCRT CRT objects), so its partial GCC must not shadow a full WinLibs compiler.
# WinLibs installed by winget is preferred; common standalone locations are fallbacks.
$assemblerCandidates = @()
$wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
if (Test-Path -LiteralPath $wingetRoot) {
    $assemblerCandidates += Get-ChildItem -LiteralPath $wingetRoot -Recurse -Filter 'as.exe' -ErrorAction SilentlyContinue | Select-Object -First 5
}
foreach ($root in @('C:\msys64\mingw64\bin', 'C:\mingw64\bin', 'C:\Program Files\Git\mingw64\bin')) {
    $candidate = Join-Path $root 'as.exe'
    if (Test-Path -LiteralPath $candidate) { $assemblerCandidates += Get-Item -LiteralPath $candidate }
}
$assembler = $assemblerCandidates | Select-Object -First 1
if ($assembler) {
    $paths.Add((Split-Path $assembler.FullName))
} else {
    Write-Warning 'No GNU as.exe found. Install MinGW-w64/WinLibs or set PATH before running cargo.'
}
foreach ($candidate in @($targetBin, $selfContained)) {
    if (Test-Path -LiteralPath $candidate) { $paths.Add($candidate) }
}

$env:RUSTUP_TOOLCHAIN = $Toolchain
$env:PATH = ($paths -join ';') + ';' + $env:PATH
Write-Host "Using Rust toolchain $Toolchain"
if ($assembler) { Write-Host "MinGW tool directory: $(Split-Path $assembler.FullName)" }
