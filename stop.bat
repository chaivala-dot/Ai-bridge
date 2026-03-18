@echo off
title AI Bridge - Stop
color 0C
echo.
echo  ============================================
echo    AI Bridge - Stopping...
echo  ============================================
echo.

:: Find the PID listening on port 8080 and kill it
echo [..] Looking for AI Bridge server on port 8080...

for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr "LISTENING"') do (
    echo [..] Found server process (PID: %%p) - stopping it...
    taskkill /PID %%p /F >nul 2>&1
    if %errorlevel% equ 0 (
        echo  [OK] AI Bridge server stopped!
    ) else (
        echo  [WARN] Could not stop process %%p - it may have already stopped.
    )
    goto :done
)

echo  [INFO] No server found running on port 8080. Already stopped!

:done
echo.
echo  ============================================
echo    AI Bridge Stopped.
echo  ============================================
echo.
timeout /t 2 /nobreak >nul
