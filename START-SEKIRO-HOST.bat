@echo off
title Sekiro Browser Edition - Windows Host Streaming Server
echo ====================================================================
echo  SEKIRO: SHADOWS DIE TWICE - BROWSER EDITION WINDOWS HOST LAUNCHER
echo ====================================================================
echo.
echo  You do NOT upload your 15 GB Sekiro files anywhere.
echo  Keep this folder on your Windows PC and point SEKIRO_DIR to your
echo  local 15 GB Sekiro installation directory.
echo.

if exist "sekiro.exe" (
    set "SEKIRO_DIR=%CD%"
) else (
    if "%SEKIRO_DIR%"=="" (
        set /p SEKIRO_DIR="Enter the full path to your 15 GB Sekiro folder (containing sekiro.exe and Data1-Data5.bdt): "
    )
)

set HOST=0.0.0.0
set PORT=8443

echo.
echo Inspecting local Sekiro directory: "%SEKIRO_DIR%"
node "%~dp0host-server\inspect-sekiro.js" "%SEKIRO_DIR%"
echo.
echo Starting Sekiro Host Streaming Server...
node "%~dp0host-server\server.js"
pause
