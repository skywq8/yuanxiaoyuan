@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"
title YuanXiaoYuan

echo.
echo  [INFO] start-monitor.bat retired - yxy-monitor.mjs is the OLD engine
echo         (no v17+ fixes, legacy bugs). It is archived to archive\.
echo.
echo  Use instead:
echo    yxy-launcher.bat   - double click to start everything
echo    yxy-launcher.exe   - double click (same, packaged)
echo.
echo  Opening launcher now...
timeout /t 3 >nul
call "%~dp0yxy-launcher.bat"
