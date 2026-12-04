[CmdletBinding()]
param(
    [string]$Repository = 'G:\Dear\Saya-Restic-Test',
    [string]$Archive = (Join-Path $PSScriptRoot 'backup-media-check-2026-11-18.tar.gz'),
    [string]$Restic = 'restic.exe',
    [switch]$RestoreOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-Restic {
    & $command.Source -r $Repository @args
    if ($LASTEXITCODE -ne 0) { throw "Restic failed with exit code $LASTEXITCODE." }
}

$command = Get-Command $Restic -CommandType Application
$Repository = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Repository)
if ($env:RESTIC_PASSWORD -or $env:RESTIC_PASSWORD_FILE -or $env:RESTIC_PASSWORD_COMMAND) {
    throw 'Run this test in a terminal without Restic password overrides so you can enter the password interactively.'
}
$tag = 'saya-synthetic-media-check-v1'
$pending = Join-Path $Repository 'saya-synthetic-sample.pending'
$resume = $RestoreOnly -and (Test-Path -LiteralPath $pending -PathType Leaf) -and
    ((Get-Content -LiteralPath $pending -Raw).Trim() -eq $tag)
$needSample = -not $RestoreOnly -or $resume
if ($RestoreOnly) {
    if (-not (Test-Path -LiteralPath (Join-Path $Repository 'config') -PathType Leaf)) {
        throw 'The configured test repository was not found. Reconnect the backup drive and check its drive letter.'
    }
}
if ($needSample) {
    $tar = Get-Command tar.exe -CommandType Application
    $expected = '276d070fbe488025514fd9705cee6c1735cb2f3a456013c360fde5f8c128700e'
    $Archive = (Resolve-Path -LiteralPath $Archive).Path
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $expected) {
        throw 'The sample archive SHA-256 does not match.'
    }
    if (-not $resume -and (Test-Path -LiteralPath $Repository)) {
        throw 'Choose a new repository directory for the first backup test.'
    }
    if (-not (Test-Path -LiteralPath (Split-Path -Parent $Repository) -PathType Container)) {
        throw 'The repository parent directory must already exist on the backup PC.'
    }
}

$scratch = Join-Path ([IO.Path]::GetTempPath()) ('saya-restore-' + [Guid]::NewGuid().ToString('N'))
$source = Join-Path $scratch 'snapshot'
$restored = Join-Path $scratch 'restored'
if ($needSample) {
    New-Item -Path $source -ItemType Directory -Force | Out-Null
    & $tar.Source -xzf $Archive -C $source
    if ($LASTEXITCODE -ne 0) { throw "Could not unpack the synthetic sample. Work directory: $scratch" }
}
$password = Read-Host 'Restic test repository password' -AsSecureString
if ($password.Length -eq 0) { throw 'Enter the password for this test repository.' }
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $env:RESTIC_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
    if ($needSample) {
        Push-Location -LiteralPath $source
        try {
            if (-not $resume) {
                Invoke-Restic init
                Set-Content -LiteralPath $pending -Value $tag -Encoding ASCII
            }
            Invoke-Restic backup --tag $tag .
            Remove-Item -LiteralPath $pending
        } finally {
            Pop-Location
        }
    }
    Invoke-Restic check --read-data
    Invoke-Restic restore latest --tag $tag --target $restored
} finally {
    Remove-Item Env:\RESTIC_PASSWORD -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    $password.Dispose()
}
$manifest = Get-Content -LiteralPath (Join-Path $restored 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
foreach ($entry in $manifest.files) {
    if ($entry.path -notmatch '^state/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_.-]+$' -or $entry.path -match '\.\.') {
        throw 'Invalid path in the restore manifest.'
    }
    $file = Join-Path $restored $entry.path
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.sha256) {
        throw "Restored file SHA-256 mismatch: $($entry.path)"
    }
}
if ($manifest.files.Count -ne 11) { throw 'The restored synthetic snapshot is incomplete.' }
Write-Host "PASS: Restic data check and $($manifest.files.Count) file hashes. Recovered snapshot: $restored"
