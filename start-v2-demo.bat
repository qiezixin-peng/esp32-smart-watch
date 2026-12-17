@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================================
echo   ESP32 多端协同智能穿戴监控平台 v2.0 - 一键演示启动器
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 22+ 后重试。
  pause
  exit /b 1
)

if not exist "iot-server\node_modules" (
  echo [1/2] 首次运行，正在自动安装后台依赖...
  call npm --prefix iot-server install
  if errorlevel 1 (
    echo [错误] 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

echo [2/2] 正在启动本地 MQTT + WebSocket 平台与四端虚拟仿真器...
echo       2 秒后将自动打开浏览器：http://localhost:3000
echo       关闭此黑色窗口即可停止服务。
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
call npm --prefix iot-server run demo
pause
