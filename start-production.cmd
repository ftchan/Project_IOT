@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

if not defined IOT_PORT set "IOT_PORT=18872"
set "IOT_HOST=0.0.0.0"
if not exist "node_modules\vite\bin\vite.js" (
    echo Missing dependencies. Run install-windows.cmd while online first.
    goto failed
)
if not defined IOT_PYTHON if not exist ".venv\Scripts\python.exe" (
    echo Missing Python environment. Run install-windows.cmd while online first.
    goto failed
)

echo Building production files...
call npm.cmd run build
if errorlevel 1 goto failed

echo Starting LAN service. Keep this window open. Press Ctrl+C to stop.
call npm.cmd run start:lan
if errorlevel 1 goto failed
popd
exit /b 0

:failed
echo Production startup failed. Check the message above.
popd
pause
exit /b 1
