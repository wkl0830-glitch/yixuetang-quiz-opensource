@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==========================================
echo    益學堂開源題庫系統 — 一鍵安裝精靈
echo ==========================================

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [提醒] 尚未偵測到 Node.js！
  echo 請先前往 https://nodejs.org/ 下載安裝 LTS 版本，安裝完成後再重新雙擊此檔案。
  echo.
  start "" "https://nodejs.org/"
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo.
  echo 正在首次安裝必要套件，請稍候...
  call npm install
  if errorlevel 1 (
    echo.
    echo [錯誤] 套件安裝失敗，請確認網路連線後再試一次。
    pause
    exit /b 1
  )
)

echo.
node scripts/setup.mjs
echo.
pause
