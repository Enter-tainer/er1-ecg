#!/bin/bash
#
# 从插着的 iPhone 上自动拉取诊断日志（不需要在手机上点任何界面，
# 除了**首次**插线时要点一次"信任此电脑"）。
#
# 用法:
#   bash ios/toolchain/pull_logs.sh            # 默认存到 ~/lepu-logs
#   bash ios/toolchain/pull_logs.sh /some/dir  # 自定义目录
#
# 拉取内容:
#   1. 系统崩溃日志（devicectl 的 systemCrashLogs 域）—— App 闪退的 .ips
#   2. App 数据容器里的 Documents（boot.log / er1bridge.log / RR CSV）
#
set +e

DEST="${1:-$HOME/lepu-logs}"
mkdir -p "$DEST"

# ---------- 找物理设备（排除模拟器） ----------
DEV=""
xcrun devicectl list devices > "$DEST/_devices.txt" 2>&1
DEV=$(awk '/connected/ && !/simulated/ {for (i = 1; i <= NF; i++) if ($i ~ /^[0-9A-F-]{36}$/) {print $i; exit}}' "$DEST/_devices.txt")
if [ -z "$DEV" ]; then
  # 退一步：只要有 connected 且不是 simulated 的行，取第三列
  DEV=$(grep 'connected' "$DEST/_devices.txt" | grep -v simulated | awk '{print $3}' | head -1)
fi

if [ -z "$DEV" ]; then
  echo "[!] 没有检测到已连接的物理 iPhone。"
  echo "    请插上 USB 线，并在手机上点一次「信任」。"
  echo "    当前 devicectl 看到的设备："
  sed -n '1,12p' "$DEST/_devices.txt"
  exit 1
fi
echo "设备: $DEV"
echo "输出目录: $DEST"
echo

# ---------- 1. 系统崩溃日志 ----------
echo "=== [1/2] 系统崩溃日志 ==="
mkdir -p "$DEST/crashlogs"
xcrun devicectl device copy from --device "$DEV" \
  --domain-type systemCrashLogs --source . \
  --destination "$DEST/crashlogs" 2>&1 | tail -6
echo "--- 拉到的崩溃日志（按时间，最新在前）---"
ls -1t "$DEST/crashlogs" 2>/dev/null | head -12
echo

# ---------- 2. App 数据容器 ----------
echo "=== [2/2] App 数据容器（含 boot.log）==="
xcrun devicectl device info apps --device "$DEV" > "$DEST/_apps.txt" 2>&1
BIDS=$(grep -oiE '[A-Za-z0-9.-]*(er1rrbridge|livecontainer)[A-Za-z0-9.-]*' "$DEST/_apps.txt" | sort -u)
if [ -z "$BIDS" ]; then
  echo "[!] 没在已安装列表里找到目标 App。已安装列表前 10 行："
  sed -n '1,10p' "$DEST/_apps.txt"
else
  for B in $BIDS; do
    echo "--- $B ---"
    mkdir -p "$DEST/data/$B"
    xcrun devicectl device copy from --device "$DEV" \
      --domain-type appDataContainer --domain-identifier "$B" \
      --source Documents --destination "$DEST/data/$B" 2>&1 | tail -4
  done
fi
echo
echo "=== 找到的日志文件 ==="
find "$DEST" -type f \( -name 'boot.log' -o -name '*.log' -o -name '*.csv' \) 2>/dev/null | head -20
echo
echo "=== boot.log 尾部（若有）==="
B=$(find "$DEST" -type f -name 'boot.log' 2>/dev/null | head -1)
if [ -n "$B" ]; then
  echo "文件: $B"
  tail -40 "$B"
else
  echo "（没找到 boot.log）"
fi
echo
echo "DONE"
