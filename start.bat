@echo off
title Alpha Upstox — Starting...
cd /d "%~dp0"

node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo Download it from https://nodejs.org
    pause
    exit /b 1
)

if not exist node_modules (
    echo [INFO] node_modules not found. Running npm install...
    npm install
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

if not exist .env (
    echo [WARN] .env file not found. Copying from .env.example...
    if exist .env.example (
        copy .env.example .env
        echo [WARN] Please fill in your credentials in .env before trading.
    ) else (
        echo [ERROR] No .env or .env.example found. Cannot start.
        pause
        exit /b 1
    )
)

title Alpha Upstox — Running
echo.
echo  ================================================
echo   Alpha Upstox is starting...
echo   Dashboard: http://localhost:3000
echo   Press Ctrl+C to stop.
echo  ================================================
echo.

:: Open dashboard in browser 3 seconds after server starts
start /b cmd /c "timeout /t 3 /nobreak >nul && start http://localhost:3000"

node server.js

echo.
echo [INFO] Server stopped.
pause
