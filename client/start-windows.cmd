@echo off
setlocal
title Claude Workspace
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
node "%~dp0claude-workspace.mjs" --reconnect %*
if errorlevel 1 goto failed
exit /b 0

:nonode
echo Node.js was not found. Install the LTS version from https://nodejs.org/ and run this file again.
:failed
echo.
pause
exit /b 1
