@echo off
chcp 65001 >nul
rem humanities-kb - pre-release check (double-click to run).
rem Scans tracked files for keys, book data, oversized files and local paths.
rem Non-zero exit code means: do not push.
setlocal
set "HERE=%~dp0"
set "NODE=node"
if exist "%HERE%start-panel.local.cmd" call "%HERE%start-panel.local.cmd"
echo.
"%NODE%" "%HERE%scripts\preflight-release.mjs"
echo.
pause
