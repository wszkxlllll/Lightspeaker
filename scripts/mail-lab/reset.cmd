@echo off
setlocal
set "SCRIPT=%~dp0mail-lab.ps1"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Command reset -Detached %*
exit /b %ERRORLEVEL%
