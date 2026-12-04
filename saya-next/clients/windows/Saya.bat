@echo off
setlocal DisableDelayedExpansion
set "SAYA_SPARK_PORT=8000"
if /I "%~1"=="voice" set "SAYA_SPARK_PORT=8807"
set "SAYA_LAUNCH_SCRIPT=%~dp0Open-Saya.ps1"
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -Command "$ErrorActionPreference = 'Stop'; Unblock-File -LiteralPath $env:SAYA_LAUNCH_SCRIPT; & $env:SAYA_LAUNCH_SCRIPT -SparkPort ([int]$env:SAYA_SPARK_PORT) -LocalPort 0 -Managed -RememberHost"
if errorlevel 1 (
    echo Saya did not start. Check the message above.
    pause
    exit /b 1
)
