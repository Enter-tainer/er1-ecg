#!/bin/bash
# =============================================================================
# sim_shots_v33.sh —— #40 v33 截图（单页 + 去掉记录/同步/上传）
#
# 交付：notes/assets/tech40-ux/v33/
#   01-home-dark.png        主页（深色）：连接卡（ER1 0300 · 已连接 · 94% · 红「断开」）
#                           + 实时数据（大号 HR 72 / RR / RMSSD / 测量状态）
#   02-home-light.png       主页（浅色）：验证系统分组背景/语义色在浅色下也成立
#   03-home-ax5.png         主页（AX5 字号）：大号 HR 与 46pt 系统按钮都不截断
#   04-settings.png         设置页（pageSheet）：诊断（导出日志）+ 关于（版本/构建时间）
#   05-home-dark-bottom.png 主页滚到底（深色）：功能（两个开关）+ 高级（ER1 名称匹配）
#
# 依赖（Mac，仓库根）：
#   SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim
#
# 用法：
#   bash ios/toolchain/sim_shots_v33.sh
#   ONLY="settings" bash ios/toolchain/sim_shots_v33.sh   # 只补某几张
#   SHOT_DIR=/path bash ios/toolchain/sim_shots_v33.sh
#
# 截图全部走 DemoState / ER1_UX_LIVE_DEMO 注入（仅模拟器 DEBUG 包；真机包不含），
# 不需要真机 / Worker —— v33 起也不再有任何同步/上传数据参与渲染。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/tech40/sim/ER1RRBridge.app}"
SHOT_DIR="${SHOT_DIR:-$REPO/notes/assets/tech40-ux/v33}"
BUNDLE_ID="com.mgt.er1rrbridge"
ONLY="${ONLY:-}"
AX5="UICTContentSizeCategoryAccessibilityXXXL"
# 主页 demo：ER1_DEMO_STATE=v5 给 deviceCardInfo 一份「ER1 0300 / 已连接 / 94%」，
# ER1_UX_LIVE_DEMO=1 让大号 HR / RR / RMSSD 在没有 0x03 流时也有数值（仅模拟器）。
LIVE_ENV="SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1"

[ -d "$APP" ] || { echo "!! 缺少 $APP，先跑 SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim" >&2; exit 2; }
mkdir -p "$SHOT_DIR"

# ---------------------------------------------------------------- 模拟器
echo "== 选择模拟器 =="
UDID="$(xcrun simctl list devices booted | grep -F "iPhone 18 Pro (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "$UDID" ] || UDID="$(xcrun simctl list devices available | grep -F "iPhone 18 Pro (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "${UDID:-}" ] || { echo "!! 没有可用 iPhone 18 Pro 模拟器" >&2; exit 2; }
echo "  UDID=$UDID"

xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
open -a Simulator --args -CurrentDeviceUDID "$UDID" >/dev/null 2>&1 || true
xcrun simctl status_bar "$UDID" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 >/dev/null 2>&1 || true

wanted() {
    [ -z "$ONLY" ] && return 0
    for w in $ONLY; do case "$1" in *"$w"*) return 0 ;; esac; done
    return 1
}

set_appearance() { xcrun simctl ui "$UDID" appearance "$1" >/dev/null 2>&1 || true; }

# 复位模拟器全局 defaults（uninstall 不会清掉；上一次脚本留下的开关会影响截图）
seed_defaults() {
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.hrsEnabled -bool NO >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.healthSeries -bool NO >/dev/null 2>&1 || true
    # v33 已删除的同步/上传开关：清掉历史遗留值，避免旧值影响任何残留路径
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.autoSync >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.autoUploadAfterSync >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.wifiOnlyUpload >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.notifyOnFinish >/dev/null 2>&1 || true
}

reinstall() {
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$UDID" "$APP" || { echo "!! 安装失败" >&2; return 1; }
}

shot() {
    local name="$1" wait_s="$2" envs="$3"
    shift 3 2>/dev/null || shift $#
    wanted "$name" || return 0
    local out="$SHOT_DIR/$name.png"
    echo "-- $name"
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    env $envs xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" "$@" >/dev/null 2>&1 \
        || { echo "!! 启动失败：$name"; return 1; }
    sleep "$wait_s"
    local crash
    crash="$(xcrun simctl spawn "$UDID" log show --last 20s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
             | grep -c 'Terminating app due to uncaught exception')"
    if [ "${crash:-0}" != "0" ]; then
        echo "!! 运行崩溃：$name"
        xcrun simctl spawn "$UDID" log show --last 20s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
            | grep -A 12 'Terminating app due to uncaught exception' | head -24
        return 1
    fi
    xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1 || { echo "!! 截图失败"; return 1; }
    local k size
    for k in 1 2 3; do
        size=$(stat -f%z "$out" 2>/dev/null || echo 0)
        [ "$size" -lt 1500000 ] && break
        echo "   截图疑似桌面（${size} B），2s 后重截"
        sleep 2
        xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1 || true
    done
    ls -l "$out" | awk '{print "   " $5 " B  " $9}'
}

fail=0
reinstall || exit 3
seed_defaults

# ---------------------------------------------------------------- 1) 主页：深色 / 浅色
set_appearance dark
shot "01-home-dark" 4 "$LIVE_ENV" "" || fail=$((fail + 1))

set_appearance light
shot "02-home-light" 4 "$LIVE_ENV" "" || fail=$((fail + 1))

# ---------------------------------------------------------------- 2) AX5（深色）
set_appearance dark
shot "03-home-ax5" 5 "$LIVE_ENV" "" -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail + 1))

# ---------------------------------------------------------------- 3) 设置页（pageSheet，带「完成」）
shot "04-settings" 5 "SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1" "" || fail=$((fail + 1))

# ---------------------------------------------------------------- 4) 主页滚到底（证明「高级」卡片还在）
shot "05-home-dark-bottom" 6 "$LIVE_ENV SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" || fail=$((fail + 1))

[ -z "${SIM_KEEP:-}" ] && xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1
echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ v33 截图完成"
