@echo off
rem bion.cmd: the same as scripts/bion, for cmd.exe and PowerShell (any working directory).
setlocal
if "%BION_REPO%"=="" set "BION_REPO=C:\Users\kidco\dev\bion\repo"
set "VERB=%~1"
if "%VERB%"=="" set "VERB=status"
set "F="
for %%V in (mail state gate status task cost watch lane) do if /I "%VERB%"=="%%V" set "F=%%V"
if /I "%VERB%"=="auto-report" set "F=autoReport"
if /I "%VERB%"=="check-heartbeat" set "F=checkHeartbeat"
if /I "%VERB%"=="hook" set "F=hook"
if "%F%"=="" (echo bion: unknown verb '%VERB%' 1>&2 & exit /b 2)
shift
set "ARGS="
:collect
if "%~1"=="" goto run
set ARGS=%ARGS% %1
shift
goto collect
:run
node "%BION_REPO%\node_modules\tsx\dist\cli.mjs" "%BION_REPO%\src\cli\%F%.ts" %ARGS%
