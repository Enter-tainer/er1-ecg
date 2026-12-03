#!/bin/bash
# run_local.command —— 在 Mac【本机 GUI 会话】里跑完整验收，输出同时写 /tmp/hrscan_local.log
#
# 为什么需要它：macOS 把命令行进程的蓝牙授权记在「负责进程」名下（在这里 = 终端.app），
# 纯 SSH 会话的负责进程是 sshd，系统策略直接拒绝弹窗 → CoreBluetooth 永远 unauthorized。
# 所以「拿蓝牙权限」只能在这个 GUI 终端窗口里做，点一次「允许」即可。
#
# 用法（三种都行）：
#   1. 在 Mac 终端里:   /Users/<you>/lepu-ios/tools/run_local.command
#   2. SSH 远程触发:    open -a Terminal /Users/<you>/lepu-ios/tools/run_local.command
#   3. Finder 里双击（需先 chmod +x 一次）
#
# 结果：屏幕原样显示 + /tmp/hrscan_local.log；CSV 落在 ./out/hrs.csv
# 结束时按任意键才关窗口（方便人看统计）。

cd "$(dirname "$0")" || { echo "cd 失败"; exit 1; }
LOG=/tmp/hrscan_local.log
OUT_DIR="$PWD/out"
mkdir -p "$OUT_DIR"

{
    echo "=================================================================="
    echo " hrscan 本机验收  $(date '+%Y-%m-%d %H:%M:%S')"
    echo " 如果弹出「“终端”想使用蓝牙」——请点【允许】。只需一次，以后不再问。"
    echo "=================================================================="
    echo
    echo "──── ① 被动扫描 20s：看 ER1 / ER1-RR-Bridge 在不在附近（不连接）────"
    ./hrscan list --seconds 20
    echo
    echo "──── ② 订阅 0x2A37 测 30s：逐包 + 统计 + PASS/FAIL ────"
    ./hrscan --name ER1-RR-Bridge --seconds 30 --csv "$OUT_DIR/hrs.csv"
    rc=$?
    echo
    echo "──── ② 退出码 = $rc（0=PASS  1=FAIL/没找到  3=蓝牙不可用）────"
    if [ -f "$OUT_DIR/hrs.csv" ]; then
        echo "CSV: $OUT_DIR/hrs.csv（列: t_ms,flags,hr,contact,rr_ms,rr_raw）"
        head -3 "$OUT_DIR/hrs.csv"
    fi
    echo
    echo "全部输出已保存到: $LOG"
} 2>&1 | tee "$LOG"

echo
echo "=================================================================="
echo " 完成。把本窗口输出（或 $LOG）和 $OUT_DIR/hrs.csv 发回即可。"
echo " 按任意键关闭窗口…"
read -n 1 -s
echo
