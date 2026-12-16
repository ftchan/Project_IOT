@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
(
    node scripts\update.mjs
    if errorlevel 1 (
        echo Update failed. Check the message above.
        popd
        pause
        exit /b 1
    )
    popd
    echo Update complete.
    pause
    exit /b 0
)
