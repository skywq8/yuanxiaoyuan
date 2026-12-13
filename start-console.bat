@echo off
setlocal
chcp 936 >nul
cd /d "%~dp0"
title YuanXiaoYuan Console

if /i "%~1"=="stop" goto doStop

netstat -ano | findstr ":8899" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto alreadyRunning

if not exist "%~dp0yxy-server.mjs" goto noServer

rem Node probe: bundled runtime -> YXY_NODE -> PATH
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" set "NODE=%YXY_NODE%"
if not exist "%NODE%" set "NODE=node"

rem Python/OCR probe: YXY_PY for ocr.py, bundled exe takes precedence
set "OCR_EXE=%~dp0ocr-sidecar\ocr-server.exe"
set "PY=%YXY_PY%"
if not exist "%PY%" set "PY=python"

netstat -ano | findstr ":8898" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 (
  if exist "%OCR_EXE%" (
    start "OCR sidecar" /min "%OCR_EXE%"
  ) else (
    start "OCR sidecar" /min "%PY%" "%~dp0ocr-server.py"
  )
)

echo ==========================================================
echo  YuanXiaoYuan console
echo  node : %NODE%
echo  url  : http://localhost:8899
echo  Close this window to stop the server.
echo ==========================================================
echo.

start "" http://localhost:8899
start "YXY Watchdog" /min "%NODE%" "%~dp0yxy-watchdog.mjs"
"%NODE%" yxy-server.mjs

echo.
echo [server exited] errorlevel=%errorlevel%
echo Press any key to close this window.
pause >nul
exit /b 0

:alreadyRunning
echo Console already running on port 8899 - opening browser...
start "" http://localhost:8899
timeout /t 2 >nul
exit /b 0

:noServer
echo [ERROR] yxy-server.mjs not found in "%~dp0"
echo Press any key to close this window.
pause >nul
exit /b 1

:doStop
echo Stopping watchdog and console (ports 8899 / 8898)...
if exist "%~dp0.yxy-running" del /q "%~dp0.yxy-running" >nul 2>nul
taskkill /F /FI "WINDOWTITLE eq YXY Watchdog*" >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8899" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8898" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>nul
if exist "%~dp0.yxy-watchdog" del /q "%~dp0.yxy-watchdog" >nul 2>nul
echo Done.
timeout /t 2 >nul
exit /b 0
