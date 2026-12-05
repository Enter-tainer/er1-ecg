#!/bin/bash
# =============================================================================
# sim_shots_tech66.sh —— #66「设置 › 睡眠上传」截图（真实 App / 真机模拟器 simctl）
#
# 交付（默认写入 notes/assets/tech66/）：
#   04-settings-root.png                设置首页：健康数据 ›「睡眠上传」入口 + 诊断 + 关于
#   05-settings-sleep-unconfigured.png  睡眠上传（首次）：三值为空、动作置灰 + 原因
#   06-settings-sleep-configured.png    睡眠上传（已配置）：已连接 / 上次上传 / 动作可用
#   07-settings-sleep-backfill.png      导入历史睡眠：范围 + 进行中的进度/取消
#
# 与 v35 的关系：复制 ios/toolchain/sim_shots_v35.sh 后改成 #66 专用，
# **不要**拿这个文件替换 v35（v35 仍要能复现 #40 那几张）。
#
# 状态怎么来的（不造假）：
#   * 三个凭据由 App 里的模拟器截图钩子 `ER1_SIM_SLEEP_SEED=1` 走**真实 setter** 写入
#     （SettingsView.swift / SleepSettingsView.swift 的 #if targetEnvironment(simulator)，
#      真机包里不存在），UI 走的是真实 configured 分支。
#   * 「已开启 / 上次上传时间」是 SleepSync 启动时本来就从 UserDefaults 读的两个键
#     （sleep.upload.enabled / sleep.upload.lastSyncAt），这里用 defaults 预置成样例值；
#     没有任何 UI 层面的假分支。样例域名是 .example.workers.dev，一眼能看出是样例。
#   * 「导入中」走真实 backfill 代码路径，但模拟器拿不到 HealthKit 读授权（见 07 注释），
#     所以 07 拍的是导入页布局，不是进度。
#
# 用法（Mac，仓库根 ~/tech40-work）：
#   bash ios/toolchain/sim_shots_tech66.sh
#   ONLY="04 05" bash ios/toolchain/sim_shots_tech66.sh
#   SHOT_DIR=/path bash ios/toolchain/sim_shots_tech66.sh
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/tech40/sim/ER1RRBridge.app}"
SHOT_DIR="${SHOT_DIR:-$REPO/notes/assets/tech66}"
BUNDLE_ID="com.mgt.er1rrbridge"
SIM_NAME="${TECH40_SIM_NAME:-iPhone 18 Pro}"
ONLY="${ONLY:-}"

[ -d "$APP" ] || { echo "!! 缺少 $APP，先跑 SIM_SKIP_CARGO=1 bash ios/toolchain/xcodebuild_sim.sh" >&2; exit 2; }
mkdir -p "$SHOT_DIR"

echo "== 选择模拟器 =="
UDID="$(xcrun simctl list devices booted | grep -F "$SIM_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "$UDID" ] || UDID="$(xcrun simctl list devices available | grep -F "$SIM_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "${UDID:-}" ] || { echo "!! 没有可用 $SIM_NAME 模拟器" >&2; exit 2; }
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

# 清掉上一次脚本留下的 UserDefaults（uninstall 不会清这些键）
seed_defaults() {
    local k
    for k in sleep.upload.enabled sleep.upload.baseURL sleep.upload.clientID \
             sleep.upload.lastSyncAt sleep.upload.lastNightCount sleep.upload.lastNightSummary; do
        xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" "$k" >/dev/null 2>&1 || true
    done
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.hrsEnabled -bool NO >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.healthSeries -bool NO >/dev/null 2>&1 || true
}

# 06 / 07：SleepSync 启动时从 UserDefaults 读的「已开启 + 上次上传」样例值
seed_sleep_uploaded() {
    local today
    today="$(date '+%Y-%m-%d')"
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" sleep.upload.enabled -bool YES
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" sleep.upload.lastSyncAt -date "$today 07:12:00 +0800"
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" sleep.upload.lastNightCount -int 7
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" sleep.upload.lastNightSummary -string "11-08 · 6h42m"
}

clear_sleep_uploaded() {
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" sleep.upload.enabled -bool NO
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" sleep.upload.lastSyncAt >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" sleep.upload.lastNightCount >/dev/null 2>&1 || true
    xcrun simctl spawn "$UDID" defaults delete "$BUNDLE_ID" sleep.upload.lastNightSummary >/dev/null 2>&1 || true
}

reinstall() {
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$UDID" "$APP" || { echo "!! 安装失败" >&2; return 1; }
}

crash_report() {
    xcrun simctl spawn "$UDID" log show --last 20s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
        | grep -A 14 'Terminating app due to uncaught exception' | head -28
}

# 只起 App、不截图：用于先把凭据经真实 setter 写进钥匙串（后面几次启动才 configured）
warm_seed() {
    echo "-- 预热：写入样例凭据（真实 setter，仅模拟器钩子）"
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    env SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1 \
        SIMCTL_CHILD_ER1_SIM_SLEEP_SEED=1 \
        SIMCTL_CHILD_ER1_SIM_SLEEP_PAGE=sleep \
        xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" >/dev/null 2>&1
    sleep 3
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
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
        crash_report
        return 1
    fi
    xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1 || { echo "!! 截图失败"; return 1; }
    ls -l "$out" | awk '{print "   " $5 " B  " $9}'
}

fail=0
reinstall || exit 3
seed_defaults

# 全部用浅色截图（Form/语义色在浅色下最容易看出层次）；深色另跑 ONLY=dark 自查
set_appearance light

# ---------------------------------------------------------------- 04 设置首页
clear_sleep_uploaded
envs="SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1"
shot "04-settings-root" 4 "$envs" || fail=$((fail + 1))

# ---------------------------------------------------------------- 05 睡眠上传：首次（三值空）
envs="SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1 SIMCTL_CHILD_ER1_SIM_SLEEP_PAGE=sleep SIMCTL_CHILD_ER1_SIM_SLEEP_RESET=1"
shot "05-settings-sleep-unconfigured" 5 "$envs" || fail=$((fail + 1))

# ---------------------------------------------------------------- 06 睡眠上传：已配置
# 真实 setter 先把样例凭据写进 UserDefaults/钥匙串（这一次不进截图），
# 再预置「已开启 + 上次上传时间」两个 SleepSync 启动时本来就会读的键。
warm_seed
seed_sleep_uploaded
envs="SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1 SIMCTL_CHILD_ER1_SIM_SLEEP_PAGE=sleep"
shot "06-settings-sleep-configured" 6 "$envs" || fail=$((fail + 1))

# ---------------------------------------------------------------- 07 导入历史睡眠
# 说明：模拟器里 HealthKit 读授权拿不到（系统授权弹窗没法自动点），一次导入会在
# 第一个 30 天窗口就失败；「导入中」的进度/取消状态拍不到，这里拍的是导入页的真实布局
# （范围选择 + 开始导入 + 说明）。不 P 图、不伪造进度。
envs="SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1 SIMCTL_CHILD_ER1_SIM_SLEEP_PAGE=backfill"
shot "07-settings-sleep-backfill" 5 "$envs" || fail=$((fail + 1))

[ -z "${SIM_KEEP:-}" ] && xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1
echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ #66 截图完成"
