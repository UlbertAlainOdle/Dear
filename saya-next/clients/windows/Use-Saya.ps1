[CmdletBinding()]
param(
    [ValidateSet('Configure', 'Chat', 'Research', 'Notify', 'Backup')] [string]$Mode = 'Chat',
    [string]$Spark,
    [string]$BackupRepository,
    [string]$Restic
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$install = Join-Path $env:LOCALAPPDATA 'Saya'
$settingsFile = Join-Path $install 'settings.json'
$tokenFile = Join-Path $install 'notifications.token'

if ($Mode -eq 'Configure') {
    if (-not $Spark) { $Spark = Read-Host 'SSH alias or user@host for Spark' }
    if ($Spark -notmatch '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$') {
        throw 'Use the existing SSH alias, host name, or user@host for Spark.'
    }
    if (-not $BackupRepository) { $BackupRepository = 'G:\Dear\Saya-Restic-Media-Test' }
    if (-not $Restic) { $Restic = 'restic.exe' }
    $ssh = Get-Command ssh.exe -CommandType Application
    $scp = Get-Command scp.exe -CommandType Application
    $remoteRoot = '/home/saya/Dear'
    New-Item -ItemType Directory -Path $install -Force | Out-Null
    $incoming = Join-Path $install ('token-' + [guid]::NewGuid().ToString('N'))
    try {
        & $ssh.Source -T -o ConnectTimeout=10 $Spark "bash $remoteRoot/saya-next/scripts/notification-review.sh start"
        if ($LASTEXITCODE -ne 0) { throw 'Could not start the Saya notification service on Spark.' }
        & $scp.Source "${Spark}:$remoteRoot/.saya-tools/notification-review/windows.token" $incoming
        if ($LASTEXITCODE -ne 0 -or (Get-Content -LiteralPath $incoming -Raw).Trim() -cnotmatch '^[a-f0-9]{64}$') {
            throw 'Could not retrieve the Saya notification token.'
        }
        $check = Start-Process -FilePath $ssh.Source -NoNewWindow -Wait -PassThru -ArgumentList @(
            '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', $Spark, 'true'
        )
        $unattended = $check.ExitCode -eq 0
        $check.Dispose()
        $files = @('Use-Saya.ps1', 'Open-Saya.ps1', 'Start-SayaNotifications.ps1', 'Test-SayaBackup.ps1',
            'backup-media-check-2026-11-18.tar.gz')
        if ($PSScriptRoot -ne $install) {
            foreach ($file in $files) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $install -Force }
        }
        Move-Item -LiteralPath $incoming -Destination $tokenFile -Force
        @{
            Spark = $Spark
            BackupRepository = $BackupRepository
            Restic = $Restic
            UnattendedSSH = $unattended
        } | ConvertTo-Json | Set-Content -LiteralPath $settingsFile -Encoding UTF8
    } finally {
        if (Test-Path -LiteralPath $incoming) { Remove-Item -LiteralPath $incoming -Force }
    }
    Write-Host "Saya profile saved in $install. Automatic SSH reconnection: $unattended."
    return
}

if (-not (Test-Path -LiteralPath $settingsFile -PathType Leaf)) {
    throw 'Run Use-Saya.ps1 -Mode Configure from the verified package first.'
}
$settings = Get-Content -LiteralPath $settingsFile -Encoding UTF8 -Raw | ConvertFrom-Json
switch ($Mode) {
    'Chat' {
        & (Join-Path $install 'Open-Saya.ps1') -Spark $settings.Spark -SparkPort 8806 -LocalPort 8806 -Managed
    }
    'Research' {
        & (Join-Path $install 'Open-Saya.ps1') -Spark $settings.Spark -SparkPort 8787 -LocalPort 8787
    }
    'Notify' {
        $notify = @{ TokenFile = $tokenFile; Spark = $settings.Spark; UnattendedSSH = [bool]$settings.UnattendedSSH }
        & (Join-Path $install 'Start-SayaNotifications.ps1') @notify
    }
    'Backup' {
        $existing = Test-Path -LiteralPath (Join-Path $settings.BackupRepository 'config') -PathType Leaf
        $backup = @{ Repository = $settings.BackupRepository; Restic = $settings.Restic; RestoreOnly = $existing }
        & (Join-Path $install 'Test-SayaBackup.ps1') @backup
    }
}
