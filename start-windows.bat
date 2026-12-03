@echo off
setlocal enabledelayedexpansion
title MAXXENDATA Vault - Zero-Knowledge Backup Server (D:\MAXXENDATA)

echo ========================================================
echo   MAXXENDATA Vault - Windows D:\ Drive Launcher
echo ========================================================
echo.

if not exist "D:\" (
  echo [ERROR] D:\ drive was not detected on this system.
  echo MAXXENDATA Vault is configured to store data strictly on D:\ and never on C:\.
  pause
  exit /b 1
)

set VAULT_ROOT_DIR=D:\MAXXENDATA
set PORT=4800
set NODE_ENV=production

if not exist "D:\MAXXENDATA" mkdir "D:\MAXXENDATA"
if not exist "D:\MAXXENDATA\blobs" mkdir "D:\MAXXENDATA\blobs"
if not exist "D:\MAXXENDATA\thumbs" mkdir "D:\MAXXENDATA\thumbs"
if not exist "D:\MAXXENDATA\db" mkdir "D:\MAXXENDATA\db"
if not exist "D:\MAXXENDATA\tmp" mkdir "D:\MAXXENDATA\tmp"

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

if not exist "dist" (
  echo Building production web interface...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
  )
)

echo.
echo Starting MAXXENDATA Vault on http://localhost:4800
echo Vault Root Directory: %VAULT_ROOT_DIR%
echo.
start "" "http://localhost:4800"
call npx tsx server.ts
pause
