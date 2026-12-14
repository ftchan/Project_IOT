@echo off
setlocal EnableExtensions DisableDelayedExpansion

pushd "%~dp0" || (
    echo Could not open the project directory.
    pause
    exit /b 1
)

where npm.cmd >nul 2>&1
if errorlevel 1 (
    echo npm was not found. Install Node.js 22.12 or later and reopen this window.
    goto failed
)

if not exist "node_modules\vite\bin\vite.js" (
    echo Frontend dependencies are missing. See the installation steps in README.md.
    goto failed
)

if not defined IOT_DEV_PORT set "IOT_DEV_PORT=18872"
echo Starting preview. Open http://127.0.0.1:%IOT_DEV_PORT%/ once Vite is ready.
echo Keep this window open while using the preview. Press Ctrl+C to stop.
call npm.cmd run dev:preview -- --lan
if errorlevel 1 goto failed

popd
exit /b 0

:failed
echo Preview exited with an error. See the output above.
popd
pause
exit /b 1
