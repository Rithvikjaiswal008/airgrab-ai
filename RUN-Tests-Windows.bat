@echo off
title AirGrab AI v2.0 - Unit Tests
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [!] Node.js is required to run CLI unit tests.
    echo     Install Node.js 18+ from https://nodejs.org/
    pause
    exit /b 1
)

echo [*] Running AirGrab AI automated unit tests...
echo.
node tests\unit\run_unit_tests.js
echo.
pause
