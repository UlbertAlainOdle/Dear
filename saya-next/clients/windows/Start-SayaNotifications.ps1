[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$TokenFile,
    [ValidateRange(1024, 65535)] [int]$LocalPort = 8800,
    [switch]$ProbeOnly,
    [string]$Spark,
    [switch]$UnattendedSSH
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
if ($token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid Saya notification token.' }
$address = "http://127.0.0.1:$LocalPort"
$headers = @{ Authorization = "Bearer $token" }

function Invoke-SayaNotification($Action, $Data) {
    Invoke-RestMethod -Uri "$address/api/notifications/$Action" -Method Post -Headers $headers `
        -ContentType 'application/json' -Body (ConvertTo-Json -InputObject $Data -Compress) `
        -MaximumRedirection 0 -TimeoutSec 3 -UseBasicParsing
}

if ($ProbeOnly) {
    $result = Invoke-SayaNotification heartbeat @{}
    @{ online = $result.online; expires_at = $result.expires_at } | ConvertTo-Json -Compress
    return
}
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::UserInteractive -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Run powershell.exe -STA in the signed-in Windows desktop session.'
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$mutex = [Threading.Mutex]::new($false, "Local\SayaNotifications-$LocalPort")
try {
    $locked = $mutex.WaitOne(0)
} catch [Threading.AbandonedMutexException] {
    $locked = $true
}
if (-not $locked) {
    $mutex.Dispose()
    throw "Saya notifications are already running for port $LocalPort."
}

$desktop = @{
    Icon = $null
    Offer = $null
    Click = $null
    Requested = $false
    Connected = $null
}
$tunnel = @{ Process = $null; RetryAt = [DateTime]::MinValue }
if ($Spark) {
    if ($Spark -notmatch '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$') {
        throw 'Invalid Spark SSH host.'
    }
    $ssh = Get-Command ssh.exe -CommandType Application
    $batchMode = if ($UnattendedSSH) { 'yes' } else { 'no' }
    $forward = "127.0.0.1:${LocalPort}:127.0.0.1:8800"
    $sshArgs = @('-T', '-o', "BatchMode=$batchMode", '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
        '-L', $forward, $Spark, 'bash /home/saya/Dear/saya-next/scripts/notification-review.sh serve')
}

function Update-SayaTunnel {
    if (-not $Spark) { return }
    if ($tunnel.Process -and -not $tunnel.Process.HasExited) { return }
    if ($tunnel.Process -and -not $UnattendedSSH) {
        [Windows.Forms.Application]::ExitThread()
        Write-Warning 'The SSH connection ended. Rerun Notify to sign in again.'
        return
    }
    if ([DateTime]::UtcNow -lt $tunnel.RetryAt) { return }
    $tunnel.RetryAt = [DateTime]::UtcNow.AddSeconds(15)
    if ($tunnel.Process) { $tunnel.Process.Dispose() }
    $tunnel.Process = Start-Process -FilePath $ssh.Source -NoNewWindow -PassThru -ArgumentList $sshArgs
}

function Clear-SayaBalloon {
    if ($desktop.Icon) {
        $desktop.Icon.Visible = $false
        $desktop.Icon.Dispose()
    }
    $desktop.Icon = $null
    $desktop.Offer = $null
    $desktop.Requested = $false
}

function Send-SayaClick {
    if (-not $desktop.Click) { return }
    $click = $desktop.Click
    try {
        $response = Invoke-SayaNotification ack $click
        Write-Host "Click $($response.id): $($response.stage)."
    } catch {
        $http = $_.Exception.PSObject.Properties['Response']
        if (-not $http -or -not $http.Value -or [int]$http.Value.StatusCode -ne 404) { throw }
        Write-Host "Click $($click.id) refers to an offer that no longer exists."
    }
    $desktop.Click = $null
}

function Update-SayaDesktop {
    Send-SayaClick
    $result = Invoke-SayaNotification heartbeat @{}
    if ($desktop.Connected -ne $true) { Write-Host "Connected to Saya at $address." }
    $desktop.Connected = $true
    $offer = $result.offer
    if ($desktop.Offer -and (-not $offer -or $offer.offer -ne $desktop.Offer.offer)) {
        Clear-SayaBalloon
    }
    if (-not $offer) { return }
    if ($offer.path -cnotmatch '^/research(?:#[a-zA-Z0-9][a-zA-Z0-9._-]{0,95})?$') {
        throw 'Invalid research link in notification.'
    }
    if ($offer.shown_at) { return }
    if (-not $desktop.Icon) {
        $icon = [Windows.Forms.NotifyIcon]::new()
        $desktop.Icon = $icon
        $desktop.Offer = $offer
        $icon.Icon = [Drawing.SystemIcons]::Information
        $icon.Text = 'Saya'
        $icon.add_BalloonTipClicked({
            param($sender, $eventArgs)
            if ($sender -ne $desktop.Icon -or -not $desktop.Offer) { return }
            $item = $desktop.Offer
            try {
                Start-Process -FilePath "$address$($item.path)"
            } catch {
                Write-Warning "Unable to open the research page for $($item.id)."
            }
            $desktop.Click = @{ id = $item.id; offer = $item.offer }
            try {
                Send-SayaClick
            } catch {
                Write-Warning 'Click receipt pending. Retrying over the Saya tunnel.'
            }
        })
        $icon.Visible = $true
    }
    if (-not $desktop.Requested) {
        $desktop.Icon.ShowBalloonTip(10000, $offer.title, 'Open the research workbench.', 'Info')
        $desktop.Requested = $true
    }
    $null = Invoke-SayaNotification shown @{ id = $offer.id; offer = $offer.offer }
}

$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 5000
$timer.add_Tick({
    try {
        Update-SayaTunnel
        Update-SayaDesktop
    } catch {
        if ($desktop.Connected -ne $false) { Write-Warning 'Saya connection or notification failed. Check the SSH tunnel.' }
        $desktop.Connected = $false
    }
})
try {
    Write-Host 'Saya notification client is running. Close this window to exit.'
    Update-SayaTunnel
    $timer.Start()
    [Windows.Forms.Application]::Run()
} finally {
    $timer.Dispose()
    Clear-SayaBalloon
    if ($tunnel.Process) {
        if (-not $tunnel.Process.HasExited) { Stop-Process -InputObject $tunnel.Process -ErrorAction SilentlyContinue }
        $tunnel.Process.Dispose()
    }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
