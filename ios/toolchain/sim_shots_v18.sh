#!/bin/bash
# =============================================================================
# sim_shots_v18.sh —— #40 UX v5（v18）「记录」页四段结构截图
#
# 交付：notes/assets/tech40-ux/v18/
#   records-v5-dark.png            主态（深色）：设备 / 同步 / 上传 / 记录
#   records-v5-dark-bottom.png     主态滚到底（四条记录 + 三种阶段 chip）
#   records-v5-light.png           主态（浅色）
#   records-v5-light-bottom.png    浅色滚到底（chip 的 High-Contrast 变体）
#   records-v5-ax5.png             AX5 字号（chip 并进 meta 行，不压内容）
#   records-v5-ax5-bottom.png      AX5 + 滚到底（记录行逐行看）
#   records-v5-syncing.png         同步中（第 2 条 · 共 2 条 · 45% + 进度条 + 停止）
#   records-v5-uploading.png       上传中（4/6 个文件 · 11.2 MB · 66% + 停止）
#   records-v5-sync-failed.png     同步失败（红 title + 人话 + 重试）
#   records-v5-upload-failed.png   上传失败（红 title + 人话 + 重试）
#   records-v5-empty.png           空态（没有待同步/待上传记录 + 暂无记录）
#   records-v5-unconfigured.png    未配置上传（上传段「未配置上传 + 去设置」，无 banner）
#   settings-v18-dark.png          设置页：自动同步 / 同步后自动上传 / 仅 Wi-Fi / 通知
#
# 依赖：先 SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim
#
# 用法（Mac，仓库根）：
#   bash ios/toolchain/sim_shots_v18.sh
#   ONLY="light ax5" bash ios/toolchain/sim_shots_v18.sh      # 只补某几张
#   SHOT_DIR=/path bash ios/toolchain/sim_shots_v18.sh
#   SIM_APP=/path/ER1RRBridge.app ...
#   SIM_KEEP=1（保留模拟器在前台）
#
# 截图全部走 DemoState 注入（模拟器专用，真机包不含），所以不需要真机/Worker。
# 另外脚本开头跑一次「测试连接 URL 自测」（ER1_SELFTEST_URL=1，v18 修的真机 bug）。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/tech40/sim/ER1RRBridge.app}"
SHOT_DIR="${SHOT_DIR:-$REPO/notes/assets/tech40-ux/v18}"
BUNDLE_ID="com.mgt.er1rrbridge"
ONLY="${ONLY:-}"
AX5="UICTContentSizeCategoryAccessibilityXXXL"
XL="UICTContentSizeCategoryXL"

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

wanted() {  # wanted <name>：ONLY 为空则全部
    [ -z "$ONLY" ] && return 0
    for w in $ONLY; do case "$1" in *"$w"*) return 0 ;; esac; done
    return 1
}

set_appearance() { xcrun simctl ui "$UDID" appearance "$1" >/dev/null 2>&1 || true; }

# 注意：`simctl spawn defaults write` 写的是**模拟器全局域**，uninstall 不会清掉，
# 上一次跑 v15 脚本留下的 er1.autoSync=NO 会一直生效。这里显式复位成默认值。
seed_defaults() {
    local d
    d="$UDID"
    xcrun simctl spawn "$d" defaults write "$BUNDLE_ID" er1.autoSync -bool YES >/dev/null 2>&1 || true
    xcrun simctl spawn "$d" defaults delete "$BUNDLE_ID" er1.autoUploadAfterSync >/dev/null 2>&1 || true
    xcrun simctl spawn "$d" defaults delete "$BUNDLE_ID" er1.wifiOnlyUpload >/dev/null 2>&1 || true
    xcrun simctl spawn "$d" defaults delete "$BUNDLE_ID" er1.notifyOnFinish >/dev/null 2>&1 || true
    xcrun simctl spawn "$d" defaults delete "$BUNDLE_ID" er1.workerBaseURL >/dev/null 2>&1 || true
}

reinstall() {
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$UDID" "$APP" || { echo "!! 安装失败" >&2; return 1; }
}

app_log_path() {
    local data
    data="$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data 2>/dev/null)"
    [ -n "$data" ] && echo "${data}/Documents/er1bridge.log"
}

# shot <名字> <等待秒> <env 串> [launch 参数...]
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

# ---------------------------------------------------------------- 0) URL 自测（v18 bug）
echo "== 测试连接 URL 自测（ER1_SELFTEST_URL=1）=="
reinstall || exit 3
env SIMCTL_CHILD_ER1_SELFTEST_URL=1 SIMCTL_CHILD_ER1_DEMO_STATE=v5 \
    xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
sleep 3
LOG="$(app_log_path)"
if [ -n "${LOG:-}" ] && [ -f "$LOG" ]; then
    grep -E 'URL 自测' "$LOG" | tail -8
    if grep -q 'URL 自测汇总：PASS' "$LOG"; then
        echo "   ✅ URL 自测 PASS"
    else
        echo "   !! URL 自测未通过（见 $LOG）"
        fail=$((fail + 1))
    fi
else
    echo "   !! 读不到 App 日志（跳过 URL 自测断言）"
fi
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true

# ---------------------------------------------------------------- 1) 未配置上传（容器干净、无 demo）
set_appearance dark
seed_defaults
if wanted "records-v5-unconfigured-dark"; then
    reinstall || fail=$((fail + 1))
    shot "records-v5-unconfigured-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=" "" || fail=$((fail + 1))
fi

# ---------------------------------------------------------------- 2) 主态：深 / 浅 / AX5 / XL
reinstall || fail=$((fail + 1))
set_appearance dark
shot "records-v5-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5" "" || fail=$((fail + 1))
shot "records-v5-dark-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))
set_appearance light
shot "records-v5-light" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5" "" || fail=$((fail + 1))
shot "records-v5-light-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))
set_appearance dark

shot "records-v5-ax5" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=v5" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail + 1))
shot "records-v5-ax5-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail + 1))
shot "records-v5-xl" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=v5" "" \
    -UIPreferredContentSizeCategoryName "$XL" || fail=$((fail + 1))

# ---------------------------------------------------------------- 3) 两段进度 / 失败 / 空态
shot "records-v5-syncing" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5sync" "" || fail=$((fail + 1))
shot "records-v5-uploading" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5upload" "" || fail=$((fail + 1))
shot "records-v5-sync-failed" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5syncfail" "" || fail=$((fail + 1))
shot "records-v5-upload-failed" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5uploadfail" "" || fail=$((fail + 1))
shot "records-v5-empty" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=v5empty" "" || fail=$((fail + 1))
shot "records-v5-syncing-bottom" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=v5sync SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail + 1))

# ---------------------------------------------------------------- 4) 设置页（同步后自动上传）
seed_defaults
if wanted "settings-v18-dark"; then
    reinstall || fail=$((fail + 1))
fi
shot "settings-v18-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" || fail=$((fail + 1))
shot "settings-v18-ax5" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail + 1))

[ -z "${SIM_KEEP:-}" ] && xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1
echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ v18（UX v5）截图完成"
