@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [Observatory] Electron is missing. Run npm install in this directory first.
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" . %*
