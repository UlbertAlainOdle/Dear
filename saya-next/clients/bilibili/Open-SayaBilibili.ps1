[CmdletBinding()]
param([switch]$Setup)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::UserInteractive) {
    throw 'Open the Bilibili profile from the signed-in Windows desktop.'
}

$locations = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA) | Where-Object { $_ }
$browser = $locations | ForEach-Object { Join-Path $_ 'Microsoft\Edge\Application\msedge.exe' } |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
$setupPage = 'edge://extensions/'
if (-not $browser) {
    $setupPage = 'chrome://extensions/'
    $browser = $locations | ForEach-Object { Join-Path $_ 'Google\Chrome\Application\chrome.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (-not $browser) { throw 'Microsoft Edge or Google Chrome is required.' }

$profile = Join-Path $env:LOCALAPPDATA 'Saya\BilibiliProfile'
$argsForBrowser = @(('--user-data-dir="' + $profile + '"'), '--no-first-run', '--new-window')
if ($Setup) {
    $argsForBrowser += $setupPage
    Write-Host ('Load unpacked extension from: ' + (Join-Path $PSScriptRoot 'extension'))
}
$argsForBrowser += 'https://www.bilibili.com/'
Start-Process -FilePath $browser -ArgumentList $argsForBrowser
