# Loads the BloodScript toolchain (Blood 0.0.23 + LLVM + the bloodscript CLI) into the current PowerShell session.
# Usage from the bloodscript folder:  . .\scripts\env.ps1   (dot + space + path)
# Run .\scripts\setup.ps1 first if Blood 0.0.23 is not in toolchain\blood-0.0.23 yet.
# LLVM is found via BLOODSCRIPT_LLVM (folder containing clang.exe), C:\Program Files\LLVM\bin, or PATH.
$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$bloodBin    = Join-Path $projectRoot 'toolchain\blood-0.0.23\bin'
$cliBin      = Join-Path $projectRoot 'bin'

if (-not (Test-Path (Join-Path $bloodBin 'blood.exe'))) {
    throw "Blood toolchain not found at $bloodBin. Run .\scripts\setup.ps1 first, or download Blood v0.0.23 manually (see README.md -> Requirements & setup)."
}

# Resolve LLVM/Clang: explicit override first, then the default Windows install, then PATH.
$llvmBin = $env:BLOODSCRIPT_LLVM
if (-not $llvmBin) {
    foreach ($candidate in @('C:\Program Files\LLVM\bin', 'C:\Program Files (x86)\LLVM\bin')) {
        if (Test-Path (Join-Path $candidate 'clang.exe')) { $llvmBin = $candidate; break }
    }
}
if (-not $llvmBin) {
    $clang = Get-Command clang.exe -ErrorAction SilentlyContinue
    if ($clang) { $llvmBin = Split-Path -Parent $clang.Source }
}
if (-not $llvmBin -or -not (Test-Path (Join-Path $llvmBin 'clang.exe'))) {
    throw "LLVM/Clang not found. Install LLVM 23.x (tested with 23.1.7) and make sure clang.exe is on PATH, in C:\Program Files\LLVM\bin, or in the folder named by `$env:BLOODSCRIPT_LLVM."
}

foreach ($dir in @($cliBin, $llvmBin, $bloodBin)) {
    $needle = $dir.TrimEnd('\')
    $parts = @($env:PATH -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $needle) })
    $env:PATH = (@($dir) + $parts) -join ';'
}

$env:BLOOD              = Join-Path $bloodBin 'blood.exe'
$env:BLOOD_CC           = Join-Path $llvmBin 'clang.exe'
$env:BLOODSCRIPT_BLOOD  = $env:BLOOD

Write-Host "BloodScript toolchain loaded: $(& $env:BLOOD --version)"
