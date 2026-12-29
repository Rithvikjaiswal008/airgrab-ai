@echo off
title AirGrab AI v2.0 - Local Server
cd /d "%~dp0"

echo.
echo  ========================================
echo   AirGrab AI v2.0 - Touchless Transfer
echo   Grab. Move. Release. Transfer.
echo  ========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [!] Node.js is not installed.
    echo     Download Node.js LTS (18+) from https://nodejs.org/
    echo     Install it, then double-click this file again.
    echo.
    start "" "https://nodejs.org/"
    pause
    exit /b 1
)

echo [OK] Node.js found:
node -v
echo.
echo [*] Starting AirGrab AI discovery ^& signaling server...
echo [*] Opening http://localhost:8000 in your browser...
echo     (Keep this window open while using AirGrab AI)
echo.

start "" "http://localhost:8000"
node server\server.js
pause
