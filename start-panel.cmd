@echo off
rem humanities-kb - local control panel.
rem Double-click this file (no arguments): starts the panel on port 7860 and opens it.
rem   start-panel.cmd [kb path] [port]
rem Close the console window to stop the panel; the knowledge base data is untouched.
rem
rem Node: defaults to `node` on PATH. If your node.exe is not on PATH, create
rem start-panel.local.cmd next to this file (it is git-ignored, stays on your machine)
rem containing one line:  set "NODE=C:\path\to\node.exe"
setlocal
set "HERE=%~dp0"
set "NODE=node"
if exist "%HERE%start-panel.local.cmd" call "%HERE%start-panel.local.cmd"
set "KB=%HERE%..\humanities-kb-live"
if not "%~1"=="" set "KB=%~1"
set "PORT=7860"
if not "%~2"=="" set "PORT=%~2"
echo Starting humanities-kb panel...
echo   node: %NODE%
echo   knowledge base: %KB%
echo   port: %PORT%
echo.
"%NODE%" "%HERE%panel\server.mjs" --kb "%KB%" --port %PORT% --open
pause
