@echo off
setlocal
set "PRODUCT_DIR=%~dp0.."
set "NODE_EXE=%PRODUCT_DIR%\runtime\node\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"
"%NODE_EXE%" "%~dp0start.cjs" %*
exit /b %ERRORLEVEL%
