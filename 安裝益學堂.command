#!/bin/bash
cd "$(dirname "$0")" || exit 1

echo "=========================================="
echo "   益學堂開源題庫系統 — 一鍵安裝精靈"
echo "=========================================="

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[提醒] 尚未偵測到 Node.js！"
  echo "請先前往 https://nodejs.org/ 下載安裝 LTS 版本，安裝完成後再重新執行。"
  open "https://nodejs.org/" 2>/dev/null || true
  read -rp "按 Enter 鍵關閉..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo ""
  echo "正在首次安裝必要套件，請稍候..."
  npm install || { read -rp "套件安裝失敗，按 Enter 鍵關閉..."; exit 1; }
fi

echo ""
node scripts/setup.mjs
echo ""
read -rp "按 Enter 鍵關閉視窗..."
