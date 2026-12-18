@echo off
setlocal
set "SCRIPT=%~dp0drill.ps1"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Command start %*
exit /b %ERRORLEVEL%
