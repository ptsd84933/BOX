@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "NODE_EXE="

rem ---- 1) 优先使用包内自带的 node.exe ----
if exist "%~dp0node.exe" set "NODE_EXE=%~dp0node.exe"

rem ---- 2) 系统 PATH 中的 node ----
if not defined NODE_EXE (
  for /f "delims=" %%P in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%P"
  )
)

rem ---- 3) 常见安装位置 ----
if not defined NODE_EXE (
  for %%D in (
    "%ProgramFiles%\nodejs\node.exe"
    "%ProgramFiles(x86)%\nodejs\node.exe"
    "%LOCALAPPDATA%\Programs\nodejs\node.exe"
    "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
  ) do (
    if not defined NODE_EXE if exist %%D set "NODE_EXE=%%~D"
  )
)

if not defined NODE_EXE (
  echo.
  echo   [错误] 未找到 Node.js 运行环境。
  echo   本压缩包内应自带 node.exe，请确认已完整解压后再运行。
  echo   或自行安装 Node.js：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo   ============================================
echo     C 盘清理助手
echo   ============================================
echo     本程序会修改部分系统设置，并非纯清理工具。
echo       - 先点「扫描分析」查看可释放空间
echo       - 会弹出 UAC 提权提示，请点「是」
echo       - 执行前请关闭正在运行的程序
echo       - 步骤作用与还原方法见 SHARING.md
echo   ============================================
echo.
echo   正在以管理员身份启动...
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -Verb RunAs -ErrorAction Stop" 2>nul

if errorlevel 1 (
  echo   [提示] 提权启动失败，可能取消了 UAC 授权。
  echo   将以普通权限启动，部分功能不可用。
  echo.
  "%NODE_EXE%" server.js
)

exit /b 0
