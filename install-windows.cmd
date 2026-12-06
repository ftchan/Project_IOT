@echo off
setlocal EnableExtensions DisableDelayedExpansion

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-windows.ps1"
if errorlevel 1 (
    echo Windows setup failed. See the message above.
    pause
    exit /b 1
)
