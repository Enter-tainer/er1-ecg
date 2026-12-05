#!/bin/bash
# =============================================================================
# sim_shots_v24.sh —— #40 UX v24 截图（用户反馈整改：A 上传后自动删 / B 系统按钮 /
#                     C 系统 grouped list / D 写入健康开关）
#
# 交付：notes/assets/tech40-ux/v24/
#   records-v24-dark.png            记录页（深色）：设备（红「断开」）/ 同步 / 上传 —— 系统按钮
#   records-v24-dark-bottom.png     记录页滚到底：四条记录 + 三种状态（已上传 / 未上传 / 未同步）
#   records-v24-light-bottom.png    同上（浅色，验证系统分组背景在浅色下也正常）
#   records-v24-uploading.png       上传中：主按钮变 gray「停止」
#   records-v24-ax5-bottom.png      AX5 字号：状态并进 meta 行首（accessory 不挤内容列）
#   settings-v24-dark.png           设置页（深色）：系统 grouped list
#   settings-v24-dark-bottom.png    设置页滚到底：存储与诊断（「清除已上传缓存」= 兜底）
#   live-v24-dark.png               实时页（深色）：大号 HR + 设备卡（filled 开始桥 / gray 重连）
#   live-v24-dark-bottom.png        实时页滚到底：功能（广播心率 / 写入健康 开关）+ 高级
#
# 依赖：先 SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim
#
# 用法（Mac，仓库根）：
#   bash ios/toolchain/sim_shots_v24.sh
#   ONLY="live" bash ios/toolchain/sim_shots_v24.sh    # 只补某几张
#   SHOT_DIR=/path bash ios/toolchain/sim_shots_v24.sh
#   SIM_KEEP=1（保留模拟器在前台）
#
# 截图全部走 DemoState / ER1_UX_* 注入（仅模拟器 DEBUG 包，真机包不含），不需要真机/Worker。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/tech40/sim/ER1RRBridge.app}"
SHOT_DIR="${SHOT_DIR:-$REPO/notes/assets/tech40-ux/v24}"
BUNDLE_ID="com.mgt.er1rrbridge"
ONLY="${ONLY:-}"
AX5="UICTContentSizeCategoryAccessibilityXXXL"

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
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.autoSync -bool YES >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.autoUploadAfterSync >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.wifiOnlyUpload >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" er1.notifyOnFinish >/dev/null 2>&1 || true
    # v24（D）：两个开关默认关，且必须能持久化（截图从「关」开始）
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.healthSeries -bool NO >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.hrsEnabled -bool NO >/dev/null 2>&1 || true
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

# ---------------------------------------------------------------- 1) 记录页（深/浅 + 滚到底）
set_appearance dark
shot "records-v24-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5" "" || fail=$((fail + 1))
shot "records-v24-dark-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))

set_appearance light
shot "records-v24-light-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))
set_appearance dark

# ---------------------------------------------------------------- 2) 上传中（gray 停止）/ AX5
shot "records-v24-uploading" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5upload" "" || fail=$((fail + 1))
shot "records-v24-ax5-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail + 1))

# ---------------------------------------------------------------- 3) 设置页
seed_defaults
shot "settings-v24-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" || fail=$((fail + 1))
shot "settings-v24-dark-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=settings SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))

# ---------------------------------------------------------------- 4) 实时页（新 UI + 两个开关）
shot "live-v24-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_UX_START_TAB=live SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1" "" \
    || fail=$((fail + 1))
shot "live-v24-dark-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_UX_START_TAB=live SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))

[ -z "${SIM_KEEP:-}" ] && xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1
echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ v24 截图完成"
