@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"
title YuanXiaoYuan Launcher
set "LOG_DIR=%~dp0data"
if exist "%~dp0.installed" if defined LOCALAPPDATA set "LOG_DIR=%LOCALAPPDATA%\YuanXiaoYuan\data"
if not exist "%LOG_DIR%" mkdir "%LOG_DIR%" >nul 2>nul
set "LOG_FILE=%LOG_DIR%\launcher-run.log"
>>"%LOG_FILE%" echo [%date% %time%] invoked arg=[%~1] cwd=[%CD%] dp0=[%~dp0]

rem Node probe: bundled runtime -> YXY_NODE -> PATH
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" set "NODE=%YXY_NODE%"
if not exist "%NODE%" set "NODE=node"
rem Python/OCR probe: bundled exe takes precedence; filter out WindowsApps Store stub
set "OCR_EXE=%~dp0ocr-sidecar\ocr-server.exe"
set "PY=%YXY_PY%"
if not exist "%PY%" set "PY=python"
set "PY_BIN="
if not exist "%OCR_EXE%" (
  if exist "%PY%" (
    set "PY_BIN=%PY%"
  ) else (
    for /f "delims=" %%P in ('where "%PY%" 2^>nul ^| findstr /i /v /c:"\WindowsApps"') do (
      if not defined PY_BIN set "PY_BIN=%%P"
    )
  )
)
set "URL=http://localhost:8899"

rem default (double-click) = start; args: start | stop | status
if /i "%~1"=="stop" goto stop
if /i "%~1"=="status" goto status
goto start

:start
netstat -ano | findstr ":8899" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto running

if not exist "%~dp0yxy-server.mjs" goto noServer

netstat -ano | findstr ":8898" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 (
  if exist "%OCR_EXE%" (
    start "OCR sidecar" /min "%OCR_EXE%"
  ) else if defined PY_BIN (
    start "OCR sidecar" /min "%PY_BIN%" "%~dp0ocr-server.py"
  )
)

echo [1/3] Starting server window...
>>"%LOG_FILE%" echo [%time%] spawning server window node=[%NODE%]
start "YuanXiaoYuan Server" "%NODE%" "%~dp0yxy-server.mjs"

echo [1b/3] Starting crash watchdog...
>>"%LOG_FILE%" echo [%time%] spawning watchdog
start "YXY Watchdog" /min "%NODE%" "%~dp0yxy-watchdog.mjs"

echo [2/3] Waiting for port 8899...
set /a tries=0
:waitLoop
set /a tries+=1
netstat -ano | findstr ":8899" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto up
if %tries% geq 30 goto fail
timeout /t 1 /nobreak >nul
goto waitLoop

:up
>>"%LOG_FILE%" echo [%time%] port up after %tries% tries
echo [3/3] Restoring monitor loop...
curl -s -X POST http://127.0.0.1:8899/api/monitor -H "Content-Type: application/json" -d "{\"action\":\"start\"}" >nul 2>nul
echo Opening %URL% ...
start "" "%URL%"
echo.
echo  ==========================================
echo   Server is RUNNING  -  %URL%
echo   The "YuanXiaoYuan Server" window must stay open.
echo   This launcher window will close automatically in 3s...
echo  ==========================================
echo.
timeout /t 3 >nul
exit /b 0

:running
echo Server already running on port 8899.
>>"%LOG_FILE%" echo [%time%] already running, opening page
curl -s -X POST http://127.0.0.1:8899/api/monitor -H "Content-Type: application/json" -d "{\"action\":\"start\"}" >nul 2>nul
echo Opening %URL% ...
start "" "%URL%"
echo.
echo  Server is RUNNING  -  %URL%
echo  This launcher window will close automatically in 3s...
echo.
timeout /t 3 >nul
exit /b 0

:stop
echo Stopping watchdog, server (8899) and OCR (8898)...
rem 先删运行锁并杀看门狗: 告诉看门狗这是「正常关闭」, 不要自动拉起
if exist "%~dp0.yxy-running" del /q "%~dp0.yxy-running" >nul 2>nul
if exist "%~dp0data\.yxy-running" del /q "%~dp0data\.yxy-running" >nul 2>nul
if exist "%LOCALAPPDATA%\YuanXiaoYuan\data\.yxy-running" del /q "%LOCALAPPDATA%\YuanXiaoYuan\data\.yxy-running" >nul 2>nul
taskkill /F /FI "WINDOWTITLE eq YXY Watchdog*" >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8899" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8898" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>nul
if exist "%~dp0.yxy-watchdog" del /q "%~dp0.yxy-watchdog" >nul 2>nul
if exist "%~dp0data\.yxy-watchdog" del /q "%~dp0data\.yxy-watchdog" >nul 2>nul
if exist "%LOCALAPPDATA%\YuanXiaoYuan\data\.yxy-watchdog" del /q "%LOCALAPPDATA%\YuanXiaoYuan\data\.yxy-watchdog" >nul 2>nul
echo Stopped.
timeout /t 2 >nul
exit /b 0

:status
netstat -ano | findstr ":8899" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 (echo Server  : NOT running) else (echo Server  : running)
netstat -ano | findstr ":8898" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 (echo OCR     : NOT running) else (echo OCR     : running)
pause
exit /b 0

:noServer
>>"%LOG_FILE%" echo [%time%] noServer hit dp0=[%~dp0]
echo [ERROR] yxy-server.mjs not found in "%~dp0"
echo Put this launcher next to yxy-server.mjs (project root).
pause
exit /b 1

:fail
>>"%LOG_FILE%" echo [%time%] FAIL port not ready in 30s
echo [FAIL] Port 8899 not ready in 30s.
echo Check the "YuanXiaoYuan Server" window for error messages.
pause
exit /b 1
