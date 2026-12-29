@echo off
title AirGrab AI v2.0 - Build Windows EXE & MSI
cd /d "%~dp0"

echo.
echo  ===============================================
echo   AirGrab AI v2.0 - Windows Installer Builder
echo   Builds: NSIS (.exe) and WiX (.msi)
echo  ===============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [!] Node.js 18+ is required. Install from https://nodejs.org/
    pause
    exit /b 1
)

where cargo >nul 2>nul
if errorlevel 1 (
    echo [!] Rust (cargo) is required. Install from https://rustup.rs/
    echo     Also install Visual Studio C++ Build Tools (Desktop development with C++).
    echo     Guide: https://v2.tauri.app/start/prerequisites/#windows
    pause
    exit /b 1
)

echo [*] Installing Tauri CLI dependencies...
call npm install
if errorlevel 1 (
    echo [!] npm install failed.
    pause
    exit /b 1
)

echo.
echo [*] Compiling Windows EXE and MSI installers...
call npm run tauri -- build --bundles nsis,msi
if errorlevel 1 (
    echo [!] Build failed. Check the error messages above.
    pause
    exit /b 1
)

echo.
echo [OK] Build complete! Installers are in:
echo      src-tauri\target\release\bundle\
echo.
explorer "src-tauri\target\release\bundle"
pause
