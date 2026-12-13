@echo off
chcp 65001 >nul
cd /d "%~dp0\.."
title yuan-active Google Drive Sync Watcher
echo Starting Google Drive clean mirror watcher...
node "%~dp0sync-gdrive.mjs" --watch
pause
