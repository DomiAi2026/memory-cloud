@echo off
setlocal
set "NODE_BIN="
if defined ONE_MEMORY_NODE if exist "%ONE_MEMORY_NODE%" set "NODE_BIN=%ONE_MEMORY_NODE%"
if not defined NODE_BIN if defined MEMCLOUD_NODE if exist "%MEMCLOUD_NODE%" set "NODE_BIN=%MEMCLOUD_NODE%"
if not defined NODE_BIN if defined ONE_MEMORY_RUNTIME_ROOT if exist "%ONE_MEMORY_RUNTIME_ROOT%\bin\node.exe" set "NODE_BIN=%ONE_MEMORY_RUNTIME_ROOT%\bin\node.exe"
if not defined NODE_BIN if defined MEMCLOUD_RUNTIME_ROOT if exist "%MEMCLOUD_RUNTIME_ROOT%\bin\node.exe" set "NODE_BIN=%MEMCLOUD_RUNTIME_ROOT%\bin\node.exe"
if not defined NODE_BIN if defined USERPROFILE if exist "%USERPROFILE%\.memcloud\current\bin\node.exe" set "NODE_BIN=%USERPROFILE%\.memcloud\current\bin\node.exe"
if not defined NODE_BIN if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\Memory Cloud\current\bin\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Memory Cloud\current\bin\node.exe"
if not defined NODE_BIN if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\One Memory\current\bin\node.exe" set "NODE_BIN=%LOCALAPPDATA%\One Memory\current\bin\node.exe"
if not defined NODE_BIN for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_BIN set "NODE_BIN=%%~fI"
if not defined NODE_BIN (
  echo Node.js runtime not found for Memory Cloud MCP. Install Memory Cloud or set ONE_MEMORY_NODE. 1>&2
  exit /b 127
)
"%NODE_BIN%" "%~dp0memory-cloud-mcp.mjs" %*
exit /b %ERRORLEVEL%
