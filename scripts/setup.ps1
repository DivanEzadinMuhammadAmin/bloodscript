#requires -Version 5.1
<#
.SYNOPSIS
  Prepares BloodScript for first use on Windows: checks Node.js and LLVM, then downloads
  and verifies the pinned Blood v0.0.23 compiler into toolchain\blood-0.0.23\.

.DESCRIPTION
  Windows x64 only. This script downloads the official Blood release from GitHub, verifies
  its SHA-256 checksum, and extracts it. It does not install system software (Node.js or
  LLVM) and does not change your PATH; after it finishes run:  . .\scripts\env.ps1

.PARAMETER LlvmDir
  Folder containing clang.exe if it is not on PATH and not in the default LLVM location.
  You can also set the BLOODSCRIPT_LLVM environment variable before running this script.

.PARAMETER ZipPath
  Optional local copy of blood-0.0.23-windows-x86_64.zip (skips the download; checksum is
  still verified).

.EXAMPLE
  .\scripts\setup.ps1
  .\scripts\setup.ps1 -LlvmDir 'D:\LLVM\bin'
#>
[CmdletBinding()]
param(
    [string]$LlvmDir = $env:BLOODSCRIPT_LLVM,
    [string]$ZipPath = ''
)

$ErrorActionPreference = 'Stop'
$bloodVersion = '0.0.23'
$bloodSha256 = '5db3eb5c56217271f373b0000e5e6f8943a2eb22bf043af9d9da8aa95a2869dc'
$releaseUrl = "https://github.com/anomalyco/blood/releases/download/v$bloodVersion/blood-$bloodVersion-windows-x86_64.zip"
$projectRoot = Split-Path -Parent $PSScriptRoot
$bloodRoot = Join-Path $projectRoot "toolchain\blood-$bloodVersion"
$bloodExe = Join-Path $bloodRoot 'bin\blood.exe'

Write-Host "BloodScript setup (Blood $bloodVersion, Windows x64)"

# --- Node.js -----------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Warning 'Node.js was not found on PATH. Install Node.js 26.x from https://nodejs.org/ (the bloodscript launcher needs it), then reopen PowerShell.'
} else {
    $nodeVersion = (& node --version 2>$null)
    $nodeMajor = 0
    if ($nodeVersion -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
    if ($nodeMajor -lt 26) {
        Write-Warning "Node.js $nodeVersion found; BloodScript is tested with Node.js 26.x (https://nodejs.org/)."
    } else {
        Write-Host "Node.js ${nodeVersion}: OK"
    }
}

# --- LLVM / Clang ------------------------------------------------------------
$llvmCandidates = @()
if ($LlvmDir) { $llvmCandidates += $LlvmDir }
$llvmCandidates += @('C:\Program Files\LLVM\bin', 'C:\Program Files (x86)\LLVM\bin')
$clangOnPath = Get-Command clang.exe -ErrorAction SilentlyContinue
if ($clangOnPath) { $llvmCandidates += (Split-Path -Parent $clangOnPath.Source) }
$foundLlvm = $null
foreach ($candidate in $llvmCandidates) {
    if ($candidate -and (Test-Path (Join-Path $candidate 'clang.exe'))) { $foundLlvm = $candidate; break }
}
if (-not $foundLlvm) {
    throw "LLVM/Clang was not found. Install LLVM 23.x (tested with 23.1.7) from https://github.com/llvm/llvm-project/releases, or set BLOODSCRIPT_LLVM to the folder containing clang.exe and run this script again."
}
Write-Host "LLVM: $foundLlvm"

# --- Blood compiler ----------------------------------------------------------
if (Test-Path $bloodExe) {
    Write-Host "Blood $bloodVersion already present at $bloodRoot (skipping download)."
} else {
    if ($bloodVersion -ne '0.0.23') {
        throw "Only Blood 0.0.23 is pinned by this setup script (got $bloodVersion)."
    }
    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("bloodscript-setup-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
    try {
        $zip = Join-Path $tempDir 'blood.zip'
        if ($ZipPath) {
            if (-not (Test-Path $ZipPath)) { throw "Archive not found: $ZipPath" }
            Copy-Item $ZipPath $zip -Force
            Write-Host "Using local archive: $ZipPath"
        } else {
            Write-Host "Downloading Blood $bloodVersion (~114 MB) from GitHub..."
            try {
                Invoke-WebRequest -Uri $releaseUrl -OutFile $zip -UseBasicParsing
            } catch {
                throw "Download failed ($releaseUrl). Check your connection, or download the zip manually and rerun: .\scripts\setup.ps1 -ZipPath <path-to-zip>`n$($_.Exception.Message)"
            }
        }

        $actualHash = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $bloodSha256.ToLowerInvariant()) {
            throw "SHA-256 mismatch for the Blood archive.`n  expected: $bloodSha256`n  actual:   $actualHash`nDelete the file and download it again from $releaseUrl"
        }
        Write-Host 'SHA-256: OK'

        $stage = Join-Path $tempDir 'stage'
        Expand-Archive -Path $zip -DestinationPath $stage -Force
        $bloodInArchive = Get-ChildItem -Path $stage -Recurse -Filter 'blood.exe' -File | Select-Object -First 1
        if (-not $bloodInArchive) { throw 'The archive did not contain blood.exe.' }
        $archiveRoot = Split-Path -Parent (Split-Path -Parent $bloodInArchive.FullName)

        New-Item -ItemType Directory -Force -Path $bloodRoot | Out-Null
        Get-ChildItem -Path $archiveRoot -Force | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination $bloodRoot -Recurse -Force
        }
        if (-not (Test-Path $bloodExe)) { throw "Extraction finished but $bloodExe is missing." }
        Write-Host "Blood $bloodVersion extracted to $bloodRoot"
    } finally {
        Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ''
Write-Host 'Setup complete. Load the toolchain in this PowerShell session:'
Write-Host '    . .\scripts\env.ps1'
Write-Host 'Then verify:'
Write-Host '    bloodscript version'
Write-Host '    bloodscript run examples/hello.bs'
