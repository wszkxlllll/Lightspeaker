@echo off
setlocal
set "PRODUCT_DIR=%~dp0..\.."
set "LIGHTSPEAKER_PHONE_MODE=loopback"
set "LIGHTSPEAKER_BIND_HOST=127.0.0.1"
set "LIGHTSPEAKER_PHONE_ORIGIN=http://127.0.0.1:4780"
set "LIGHTSPEAKER_TLS_CERT="
set "LIGHTSPEAKER_TLS_KEY="
set "LIGHTSPEAKER_TLS_CA="
call "%PRODUCT_DIR%\scripts\start.cmd" --host 127.0.0.1 --port 4780 --open
exit /b %ERRORLEVEL%
