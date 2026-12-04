@echo off
setlocal DisableDelayedExpansion
set "SAYA_LAUNCH_SCRIPT=%~dp0Import-SayaVoice.ps1"
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -Command "$ErrorActionPreference = 'Stop'; Unblock-File -LiteralPath $env:SAYA_LAUNCH_SCRIPT; & $env:SAYA_LAUNCH_SCRIPT"
if errorlevel 1 (
    echo Voice import did not complete. Check the message above.
    pause
    exit /b 1
)
pause
