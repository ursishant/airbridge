@echo off
setlocal

set "INSTALL_CONTEXT_MENU=1"
set "NO_PAUSE=0"
set "START_SERVICE=1"
:parse_args
if "%~1"=="" goto args_done
if /I "%~1"=="--no-context-menu" set "INSTALL_CONTEXT_MENU=0"
if /I "%~1"=="/no-context-menu" set "INSTALL_CONTEXT_MENU=0"
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
if /I "%~1"=="--no-start" set "START_SERVICE=0"
if /I "%~1"=="--help" (
    echo Usage: install-service-windows.bat [--no-context-menu] [--no-pause] [--no-start]
    echo.
    echo Options:
    echo   --no-context-menu  Skip registering the Windows Explorer context menu (HKCU) and SendTo action
    echo   --no-pause         Exit without waiting for a keypress
    echo   --no-start         Register startup launcher without starting immediately
    exit /b 0
)
shift
goto parse_args
:args_done

echo ============================================================
echo   Installing AirBridge 24/7 Windows Background Service
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\AirBridge.vbs"

REM Ensure Node.js is available
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Node.js is required to install the AirBridge background service.
    echo Please install Node.js from https://nodejs.org
    pause
    exit /b 1
)

REM Build frontend if missing
if not exist "%SCRIPT_DIR%server\public\index.html" (
    echo [*] Building frontend bundle...
    cd /d "%SCRIPT_DIR%frontend"
    call npm run build
    cd /d "%SCRIPT_DIR%"
)

REM Create silent background launcher in Startup folder
echo Set WshShell = CreateObject("WScript.Shell") > "%VBS_FILE%"
echo WshShell.CurrentDirectory = "%SCRIPT_DIR%" >> "%VBS_FILE%"
echo WshShell.Run "node server\index.js", 0, False >> "%VBS_FILE%"

echo [SUCCESS] AirBridge background service registered in Windows Startup folder:
echo   %VBS_FILE%
echo.
if "%INSTALL_CONTEXT_MENU%"=="1" (
    if exist "%SCRIPT_DIR%bin\airbridge.js" (
        node "%SCRIPT_DIR%bin\airbridge.js" install-context-menu
        if %ERRORLEVEL% neq 0 (
            echo [WARN] Could not register Explorer context menu. You can retry with:
            echo   node "%SCRIPT_DIR%bin\airbridge.js" install-context-menu
        )
    )
) else (
    echo [*] Skipped Windows Explorer context menu registration (--no-context-menu).
)
echo.
echo AirBridge will now start automatically in the background whenever Windows boots.
set "ACTIVE_PORT=5050"
pushd "%SCRIPT_DIR%"
for /f "usebackq delims=" %%p in (`node -e "const fs=require('fs'),path=require('path'),{getAppDataDir}=require('./server/lib/stateStore'),{resolveStartupNetworkConfig}=require('./server/lib/networkSettings');try{const s=path.join(getAppDataDir(),'.airbridge_state.json');const d=fs.existsSync(s)?JSON.parse(fs.readFileSync(s,'utf8')):{};const e={...process.env};delete e.PORT;console.log(resolveStartupNetworkConfig(e,d.networkSettings).httpPort||5050);}catch{console.log(5050);}"`) do set "ACTIVE_PORT=%%p"
popd
if "%START_SERVICE%"=="1" (
    echo Starting service now in background...
    cscript //nologo "%VBS_FILE%"
    echo AirBridge is now running on http://localhost:%ACTIVE_PORT%
)
echo.
if "%NO_PAUSE%"=="0" if not "%AIRBRIDGE_NONINTERACTIVE%"=="1" pause
