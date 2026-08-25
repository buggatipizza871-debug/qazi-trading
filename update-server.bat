@echo off
REM ============================================================
REM  MERIDIAN FX - one-click server update
REM  Copies the bot (as edited on this PC) to the VPS and restarts it.
REM  First time only: edit the line below with your VPS Tailscale IP.
REM ============================================================
set VPS=root@161.35.166.150
set KEY=-i "%~dp0meridian_key"

echo Building TypeScript (so dist can never be stale) ...
call npx tsc -p tsconfig.json
if errorlevel 1 echo WARNING: build failed - shipping existing dist

echo Syncing bot to %VPS% ...
scp %KEY% -r src dist public package.json package-lock.json ecosystem.config.js %VPS%:/opt/meridian/
scp %KEY% ..\FX-Bot-Console.html %VPS%:/opt/FX-Bot-Console.html

echo Restarting bots ...
ssh %KEY% %VPS% "cd /opt/meridian && npm install --omit=dev --silent && pm2 restart all"

echo.
echo Done. Check your phone - the app should show the new build.
pause
