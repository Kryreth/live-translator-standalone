@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul

set "ROOT=%~dp0"
for %%I in ("%ROOT%") do set "ROOT=%%~fI\"
pushd "%ROOT%" >nul

set "PORT=%~1"
if "%PORT%"=="" set "PORT=5300"
set PORT=%PORT%

echo ==============================================
echo   Live Translator Dev Environment
echo ==============================================
echo.
echo ROOT: %ROOT%
echo PORT: %PORT%
echo.

rem ---- HARD RULE: Do NOT create/copy node_modules in this project ----
rem      Use node_modules.lnk only (shared external modules).

rem ---- If a real node_modules folder exists here, stop to prevent damage ----
if exist "%ROOT%node_modules\" (
  set "IS_REPARSE="
  for /f "usebackq delims=" %%R in (`
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "$p=Get-Item -LiteralPath \"%ROOT%node_modules\" -ErrorAction SilentlyContinue;" ^
      "if($p -and ($p.Attributes -band [IO.FileAttributes]::ReparsePoint)){Write-Output 1}else{Write-Output 0}"
  `) do set "IS_REPARSE=%%R"
  if /I not "%IS_REPARSE%"=="1" (
    echo ERROR: A real node_modules folder exists at: %ROOT%node_modules
    echo Delete/rename it and keep ONLY node_modules.lnk in this folder (or a parent).
    echo This script will NOT create or install modules.
    echo.
    pause
    goto :eof
  )
)

rem ---- Find the dependencies shortcut (node_modules.lnk) in this folder or any parent ----
set "LNK="
set "SEARCH=%ROOT%"

:findlnk
if exist "%SEARCH%node_modules.lnk" (
  set "LNK=%SEARCH%node_modules.lnk"
  goto gotlnk
)

if exist "%SEARCH%node_modules" (
  set "LNK=%SEARCH%node_modules"
  goto gotlnk
)

for %%P in ("%SEARCH%..\") do set "PARENT=%%~fP\"
if /I "%PARENT%"=="%SEARCH%" goto nolk
set "SEARCH=%PARENT%"
goto findlnk

:nolk
echo ERROR: Dependencies shortcut (node_modules.lnk) not found in this folder or parents.
echo Place node_modules.lnk next to this script (or in a parent folder) then re-run.
echo.
pause
goto :eof

:gotlnk
rem ---- Resolve shortcut target path (silent) ----
set "TARGET="
for /f "usebackq delims=" %%T in (`
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$s=(New-Object -ComObject WScript.Shell).CreateShortcut(\"%LNK%\");" ^
    "$p=$s.TargetPath;" ^
    "if([string]::IsNullOrWhiteSpace($p)){$p=\"\"};" ^
    "Write-Output $p"
`) do set "TARGET=%%T"

if not defined TARGET (
  echo ERROR: Could not resolve node_modules.lnk target.
  echo.
  pause
  goto :eof
)

if not exist "%TARGET%\" (
  echo ERROR: Resolved node_modules target does not exist: %TARGET%
  echo Fix the shortcut target, then re-run.
  echo.
  pause
  goto :eof
)

rem ---- Use shared modules without creating local node_modules ----
set "NODE_PATH=%TARGET%"
set "PATH=%TARGET%\.bin;%PATH%"
set "npm_config_fund=false"
set "npm_config_audit=false"
set "npm_config_update_notifier=false"

echo Using node_modules.lnk: %LNK%
echo Resolved target:        %TARGET%
echo.
echo Running: call npm run dev
echo (close or crash will NOT close this window)
echo.

call npm run dev

echo.
pause
popd >nul
endlocal
