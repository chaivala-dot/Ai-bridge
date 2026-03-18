@echo off
title AI Bridge - Launcher
color 0A
echo.
echo  ============================================
echo    AI Bridge - Starting...
echo  ============================================
echo.

:: ── Sync VS Code extension to installed location ──
echo [1/4] Syncing VS Code extension files...
set EXT_SRC=%~dp0vscode-extension
set EXT_DST=%USERPROFILE%\.vscode\extensions\ai-bridge

if not exist "%EXT_DST%" (
    echo  [..] First time install - creating extension folder...
    mkdir "%EXT_DST%"
)

:: Copy all extension files to the VS Code extensions folder
xcopy /E /Y /Q "%EXT_SRC%\*" "%EXT_DST%\" >nul 2>&1
if %errorlevel% equ 0 (
    echo  [OK] Extension files synced to VS Code!
) else (
    echo  [WARN] Could not sync extension files. Check permissions.
)
echo.

:: ── Check if server already running on port 8080 ──
echo [2/4] Checking if server is already running...
netstat -ano | findstr ":8080" | findstr "LISTENING" >nul 2>&1
if %errorlevel% equ 0 (
    echo  [OK] Server already running on port 8080 - skipping start.
) else (
    echo  [..] Starting AI Bridge server...
    cd /d "%~dp0server"
    start /min "AI Bridge Server" cmd /c "node server.js & pause"
    cd /d "%~dp0"
    echo  [..] Waiting for server to start...
    timeout /t 2 /nobreak >nul
    echo  [OK] Server started!
)
echo.

:: ── Open VS Code ──────────────────────────────
echo [3/4] Opening VS Code...
where code >nul 2>&1
if %errorlevel% equ 0 (
    start "" code "%~dp0"
    echo  [OK] VS Code opened!
) else (
    echo  [WARN] VS Code CLI not found. Please open VS Code manually.
    echo         Open the folder: %~dp0
)
echo.

:: ── Open Chrome with claude.ai ────────────────
echo [4/4] Opening Claude.ai in Chrome...
set CHROME_PATH=
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=%ProgramFiles%\Google\Chrome\Application\chrome.exe
) else if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe
) else if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=%LocalAppData%\Google\Chrome\Application\chrome.exe
)

if defined CHROME_PATH (
    start "" "%CHROME_PATH%" "https://claude.ai"
    echo  [OK] Chrome opened with Claude.ai!
) else (
    start https://claude.ai
    echo  [OK] Opened Claude.ai in default browser.
)
echo.

echo  ============================================
echo    AI Bridge is Running!
echo  ============================================
echo.
echo  - Server:    Running on ws://localhost:8080
echo  - VS Code:   Open the AI Bridge panel (robot icon in sidebar)
echo  - Claude:    Log in if needed, then start chatting!
echo.
echo  To stop AI Bridge, run stop.bat
echo.
pause
