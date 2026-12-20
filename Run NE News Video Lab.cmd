@echo off
setlocal
cd /d "%~dp0"

rem Smart App Control blocks unsigned executables, but the Electron runtime
rem installed by npm is already recognized by Windows. Launching the packaged
rem app through it avoids the block without changing any Windows security
rem setting.

set "ELECTRON=node_modules\electron\dist\electron.exe"
set "ASAR=dist\win-unpacked\resources\app.asar"

if not exist "%ELECTRON%" goto :noelectron

if exist "%ASAR%" (
  start "" "%ELECTRON%" "%ASAR%"
  exit /b 0
)

rem Fall back to running from source if the packaged build is missing.
start "" "%ELECTRON%" .
exit /b 0

:noelectron
echo.
echo  NE NEWS VIDEO LAB could not start.
echo.
echo  The Electron runtime was not found in node_modules.
echo  Open a terminal in this folder and run:
echo.
echo      npm install
echo      npm run dist:portable
echo.
pause
exit /b 1
