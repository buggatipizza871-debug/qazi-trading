@echo off
setlocal
title Meridian FX - paper bot
cd /d "%~dp0"
echo ============================================================
echo   MERIDIAN FX - paper trading bot
echo   PAPER ONLY. Demo account. No real money.
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js is not installed.
  echo     Get it from https://nodejs.org then run this again.
  pause
  exit /b 1
)

REM Rebuild from source ONLY if TypeScript is available. The shipped dist\
REM folder is always current, so a failed build must never block startup.
if exist node_modules\typescript\bin\tsc (
  echo [1/2] Rebuilding from source...
  call node node_modules\typescript\bin\tsc -p tsconfig.json
  if errorlevel 1 echo     build reported errors - starting the shipped build instead
) else (
  echo [1/2] TypeScript not installed locally - using the shipped build.
)

if not exist dist\server.js (
  echo [X] dist\server.js is missing. Cannot start.
  pause
  exit /b 1
)

echo [2/2] Starting server...
echo.
start "" http://localhost:8181
node dist\server.js
echo.
echo Server stopped.
pause
