@echo off
setlocal

set "NO_PAUSE=0"
set "KEEP_RUNNING=0"
:parse_args
if "%~1"=="" goto args_done
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
if /I "%~1"=="--keep-running" set "KEEP_RUNNING=1"
shift
goto parse_args
:args_done

echo ============================================================
echo   Uninstalling AirBridge Windows Background Service
echo ============================================================
echo.

set "SCRIPT_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\AirBridge.vbs"
set "SENDTO_VBS=%APPDATA%\Microsoft\Windows\SendTo\Send with AirBridge.vbs"

if exist "%VBS_FILE%" (
    del /f /q "%VBS_FILE%"
    echo [OK] Removed startup shortcut: %VBS_FILE%
) else (
    echo [*] Startup shortcut was not found.
)

if "%KEEP_RUNNING%"=="0" (
    REM Remove per-user HKCU Windows Explorer context-menu verbs and SendTo launcher
    where node >nul 2>nul
    if %ERRORLEVEL% equ 0 (
        if exist "%SCRIPT_DIR%bin\airbridge.js" (
            node "%SCRIPT_DIR%bin\airbridge.js" uninstall-context-menu >nul 2>nul
        )
    )
    reg delete "HKCU\Software\Classes\*\shell\SendWithAirBridge" /f >nul 2>nul
    reg delete "HKCU\Software\Classes\Directory\shell\SendWithAirBridge" /f >nul 2>nul
    if exist "%SENDTO_VBS%" (
        del /f /q "%SENDTO_VBS%"
        echo [OK] Removed SendTo launcher: %SENDTO_VBS%
    )
    echo [OK] Cleaned up HKCU Explorer context-menu entries.

    REM Resolve persisted httpPort and PID file instead of hardcoding port 5050
    set "TARGET_PORT=5050"
    set "SERVER_PID="
    where node >nul 2>nul
    if %ERRORLEVEL% equ 0 (
        pushd "%SCRIPT_DIR%"
        for /f "usebackq delims=" %%p in (`node -e "const fs=require('fs'),path=require('path'),{getAppDataDir}=require('./server/lib/stateStore'),{resolveStartupNetworkConfig}=require('./server/lib/networkSettings');try{const s=path.join(getAppDataDir(),'.airbridge_state.json');const d=fs.existsSync(s)?JSON.parse(fs.readFileSync(s,'utf8')):{};const e={...process.env};delete e.PORT;console.log(resolveStartupNetworkConfig(e,d.networkSettings).httpPort||5050);}catch{console.log(5050);}"`) do set "TARGET_PORT=%%p"
        for /f "usebackq delims=" %%k in (`node -e "const fs=require('fs'),{getAppDataDir}=require('./server/lib/stateStore'),{getHostTokenFilePath}=require('./server/security/hostRuntimeToken');try{const f=getHostTokenFilePath(getAppDataDir(),Number(process.argv[1]));if(f&&fs.existsSync(f)){const d=JSON.parse(fs.readFileSync(f,'utf8'));if(Number.isInteger(d.pid)&&d.pid>0)console.log(d.pid);}}catch{}" %TARGET_PORT%`) do set "SERVER_PID=%%k"
        popd
    )

    if defined SERVER_PID (
        taskkill /F /PID %SERVER_PID% >nul 2>nul
        echo [OK] Stopped AirBridge background process (PID: %SERVER_PID%)
    ) else (
        for /f "tokens=5" %%a in ('netstat -aon ^| find ":%TARGET_PORT%" ^| find "LISTENING"') do (
            taskkill /F /PID %%a >nul 2>nul
            echo [OK] Stopped AirBridge background process (PID: %%a)
        )
    )
)

echo.
echo [SUCCESS] AirBridge Windows background service uninstalled successfully.
echo.
if "%NO_PAUSE%"=="0" if not "%AIRBRIDGE_NONINTERACTIVE%"=="1" pause
