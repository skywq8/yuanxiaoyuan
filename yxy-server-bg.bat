@echo off
setlocal
cd /d "%~dp0"
set "NODE=C:\Users\WQ\.workbuddy\binaries\node\versions\22.22.2\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" yxy-server.mjs > yxy-server-bg.log 2>&1
