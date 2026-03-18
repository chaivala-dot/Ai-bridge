@echo off
title AI Bridge - Installer
color 0A
echo.
echo  ============================================
echo    AI Bridge - First Time Setup
echo  ============================================
echo.

:: ── Check Node.js ────────────────────────────
echo [1/3] Checking for Node.js...
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo.
    echo  [ERROR] Node.js is NOT installed!
    echo.
    echo  Please install Node.js first:
    echo  1. Opening nodejs.org in your browser...
    echo  2. Download the LTS version
    echo  3. Run the installer
    echo  4. Come back and run install.bat again
    echo.
    start https://nodejs.org
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node --version') do set NODE_VER=%%v
echo  [OK] Node.js %NODE_VER% found!
echo.

:: ── Install server dependencies ───────────────
echo [2/3] Installing server dependencies...
cd /d "%~dp0server"
call npm install
if %errorlevel% neq 0 (
    echo  [ERROR] Failed to install server dependencies!
    pause
    exit /b 1
)
echo  [OK] Server dependencies installed!
echo.

:: ── Install VS Code extension dependencies ────
echo [3/3] Installing VS Code extension dependencies...
cd /d "%~dp0vscode-extension"
call npm install
if %errorlevel% neq 0 (
    echo  [ERROR] Failed to install VS Code extension dependencies!
    pause
    exit /b 1
)
echo  [OK] VS Code extension dependencies installed!
echo.

:: ── Done ─────────────────────────────────────
cd /d "%~dp0"
echo  ============================================
echo    Installation Complete!
echo  ============================================
echo.
echo  NEXT STEPS:
echo.
echo  1. Load the Chrome Extension:
echo     a) Open Chrome and go to: chrome://extensions
echo     b) Turn ON "Developer mode" (top right toggle)
echo     c) Click "Load unpacked"
echo     d) Select this folder: %~dp0browser-extension
echo     e) You should see "AI Bridge" appear
echo.
echo  2. Install the VS Code Extension:
echo     a) Open VS Code
echo     b) Press Ctrl+Shift+P
echo     c) Type: "Install from VSIX" OR
echo     d) Copy the vscode-extension folder to:
echo        %%USERPROFILE%%\.vscode\extensions\ai-bridge
echo.
echo  3. Daily Use:
echo     Just double-click start.bat !
echo.
pause
