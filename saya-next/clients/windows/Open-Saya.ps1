[CmdletBinding()]
param(
    [string]$Spark,
    [ValidateSet('8000', '8787', '8797', '8800', '8806', '8807')] [int]$SparkPort = 8797,
    [ValidateRange(0, 65535)] [int]$LocalPort = 8797,
    [switch]$Managed,
    [switch]$RememberHost
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($RememberHost) {
    $profileDirectory = Join-Path $env:LOCALAPPDATA 'Saya'
    $savedHost = Join-Path $profileDirectory 'desktop-spark.txt'
    $savedPort = Join-Path $profileDirectory "desktop-port-$SparkPort.txt"
}
if ($RememberHost -and -not $Spark) {
    if (Test-Path -LiteralPath $savedHost -PathType Leaf) {
        $Spark = (Get-Content -LiteralPath $savedHost -Raw).Trim()
    } else {
        $settings = Join-Path $profileDirectory 'settings.json'
        if (Test-Path -LiteralPath $settings -PathType Leaf) {
            try {
                $profile = Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
                if ($profile.PSObject.Properties['Spark']) { $Spark = $profile.Spark }
            } catch {
                Write-Verbose 'Existing Saya profile could not be read.'
            }
        }
    }
}
if (-not $Spark) {
    $Spark = Read-Host 'Spark SSH host or user@host'
}
if ($Spark -notmatch '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$') {
    throw 'Enter the SSH alias, host name, or user@host you normally use for Spark.'
}
$ssh = Get-Command ssh.exe -CommandType Application
$automaticPort = $LocalPort -eq 0
$preferredPort = 0
if ($RememberHost -and $automaticPort -and (Test-Path -LiteralPath $savedPort -PathType Leaf)) {
    $stored = (Get-Content -LiteralPath $savedPort -Raw).Trim()
    if ([int]::TryParse($stored, [ref]$preferredPort) -and $preferredPort -ge 1024 -and $preferredPort -le 65535) {
        $LocalPort = $preferredPort
    } else {
        $preferredPort = 0
    }
}
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $LocalPort)
try {
    try {
        $listener.Start()
    } catch [Net.Sockets.SocketException] {
        if (-not $automaticPort -or $LocalPort -eq 0) { throw }
        $listener.Stop()
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.Start()
        Write-Host 'The saved local port is busy. Saya will use a temporary port for this session.'
    }
    $LocalPort = $listener.LocalEndpoint.Port
} finally {
    $listener.Stop()
}
$address = "http://127.0.0.1:$LocalPort"
$page = '/'
$healthPath = '/api/health'
if ($SparkPort -eq 8000) {
    $page = '/static/Chat4o5-Modern.html'
    $healthPath = '/api/web-window/status'
}

$forward = "127.0.0.1:${LocalPort}:127.0.0.1:$SparkPort"
$sshArgs = @('-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-L', $forward)
if ($Managed) {
    $command = switch ($SparkPort) {
        8000 { 'legacy-review.sh' }
        8806 { 'semantic-review.sh' }
        8807 { 'bilibili-spark.sh' }
        default { throw 'This Spark port does not have a managed launcher.' }
    }
    $sshArgs += @('-T', $Spark, "bash /home/saya/Dear/saya-next/scripts/$command serve")
} else {
    $sshArgs += @('-N', $Spark)
}
$tunnel = Start-Process -FilePath $ssh.Source -NoNewWindow -PassThru -ArgumentList $sshArgs
try {
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
        if ($tunnel.HasExited) {
            throw 'SSH exited before the tunnel was ready. Check the SSH host and Spark port.'
        }
        $health = $null
        try {
            $health = Invoke-RestMethod -Uri "$address$healthPath" -TimeoutSec 2
        } catch {
            # The SSH server may still be waiting for interactive login.
        }
        $ready = $false
        if ($health) {
            if ($SparkPort -eq 8000) {
                $ready = $null -ne $health.PSObject.Properties['occupied'] -and
                    $null -ne $health.PSObject.Properties['finishing_request']
            } else {
                $ready = $null -ne $health.PSObject.Properties['status'] -and
                    $null -ne $health.PSObject.Properties['synthetic'] -and $health.status -eq 'ok' -and
                    $health.synthetic -eq $true
            }
        }
        if ($ready) {
            if ($RememberHost) {
                New-Item -ItemType Directory -Path $profileDirectory -Force | Out-Null
                Set-Content -LiteralPath $savedHost -Value $Spark -Encoding ASCII
                if ($automaticPort -and $preferredPort -eq 0) {
                    Set-Content -LiteralPath $savedPort -Value $LocalPort -Encoding ASCII
                }
            }
            Start-Process "$address$page"
            Write-Host "Saya is open at $address$page. Keep this window open. Press Ctrl+C to disconnect."
            $tunnel.WaitForExit()
            return
        }
        Start-Sleep -Milliseconds 500
    }
    throw "No Saya health response on $address. Confirm the Spark service and port."
} finally {
    if (-not $tunnel.HasExited) {
        Stop-Process -InputObject $tunnel -ErrorAction SilentlyContinue
    }
}
