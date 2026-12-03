#!/bin/bash
# =============================================================================
# sim_shots.sh —— 模拟器截图（**真路径**：App→Er1FileSyncAdapter→C 引擎→er1_sim 设备模拟器
#                 →IngestRunner→Uploader→mock Worker(127.0.0.1:8787)）
#
# 依赖：先 `bash ios/toolchain/sim_build.sh`（产物 out/sim/ER1RRBridge.app；
#       sim_build 会把 webble/samples/R20210930114104.dat 打成 bundle 里的 ER1SimDat.dat）。
#
# 用法（Mac，仓库根）：
#   bash ios/toolchain/sim_shots.sh [设备名]
# 环境：
#   SIM_APP=...   指定 .app（默认 <repo>/out/sim/ER1RRBridge.app）
#   SIM_KEEP=1    跑完不关模拟器
#   MOCK_PORT=8787
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/sim/ER1RRBridge.app}"
SHOT_DIR="$REPO/notes/assets/tech40-ux"
BUNDLE_ID="com.mgt.er1rrbridge"
DEVICE_NAME="${1:-}"
MOCK_PORT="${MOCK_PORT:-8787}"
WORKER="http://127.0.0.1:${MOCK_PORT}"

[ -d "$APP" ] || { echo "!! 缺少 $APP，先跑 bash ios/toolchain/sim_build.sh" >&2; exit 2; }
[ -f "$APP/ER1SimDat.dat" ] || { echo "!! bundle 里没有 ER1SimDat.dat（sim_build 没打包样例）" >&2; exit 2; }
mkdir -p "$SHOT_DIR"

# ---------------------------------------------------------------- mock Worker
if ! curl -s -m 1 "${WORKER}/__health" >/dev/null 2>&1; then
    echo "== 启动 mock Worker（:${MOCK_PORT}，PUT 延迟 1200ms 便于截「上传中」）=="
    python3 "$REPO/scripts/tech40/mock_worker.py" --port "$MOCK_PORT" --put-delay-ms 1200 --quiet \
        > /tmp/mock_worker_shots.log 2>&1 &
    MOCK_PID=$!
    sleep 1.2
    [ "$(curl -s -m 2 "${WORKER}/__health")" != "" ] || { echo "!! mock Worker 起不来" >&2; exit 3; }
else
    echo "== 复用已在运行的 mock Worker（:${MOCK_PORT}）=="
    MOCK_PID=""
fi
trap '[ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null' EXIT

# ---------------------------------------------------------------- 模拟器
echo "== 选择模拟器 =="
if [ -n "$DEVICE_NAME" ]; then
    UDID="$(xcrun simctl list devices available | grep -F "$DEVICE_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
else
    for cand in "iPhone 16 Pro" "iPhone 16" "iPhone 17" "iPhone 15 Pro" "iPhone 15"; do
        UDID="$(xcrun simctl list devices available | grep -F "$cand (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
        [ -n "$UDID" ] && DEVICE_NAME="$cand" && break
    done
fi
[ -n "${UDID:-}" ] || { echo "!! 没有可用 iPhone 模拟器" >&2; exit 2; }
echo "  设备：${DEVICE_NAME:-?}  UDID=$UDID"

echo "== boot / 深色 / 状态栏 =="
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
open -a Simulator --args -CurrentDeviceUDID "$UDID" >/dev/null 2>&1 || true
xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1 || true
xcrun simctl status_bar "$UDID" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 >/dev/null 2>&1 || true

echo "== 安装 =="
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl install "$UDID" "$APP" || { echo "!! 安装失败" >&2; exit 3; }

# 真路径公共 env：模拟设备 + 本地 Worker + 测试用 Access Token
base_env() {
    echo "SIMCTL_CHILD_ER1_SIM_REAL=1 SIMCTL_CHILD_ER1_WORKER_URL=${WORKER} \
SIMCTL_CHILD_ER1_ACCESS_CLIENT_ID=demo SIMCTL_CHILD_ER1_ACCESS_CLIENT_SECRET=demo"
}

wait_phase() {  # wait_phase <phase> <timeout_s>：轮询 App 日志里的 [shot] phase=...
    local phase="$1" timeout="${2:-25}" i
    for ((i = 0; i < timeout; i++)); do
        if xcrun simctl spawn "$UDID" log show --last "${timeout}s" --predicate 'process == "ER1RRBridge"' 2>/dev/null \
            | grep -q "\[shot\] phase=${phase}"; then
            return 0
        fi
        sleep 1
    done
    return 1
}

shot() {  # shot <名字> <fallback 等待秒> <额外 env 字符串> <目标 phase 或空> [额外 launch 参数...]
    local name="$1" wait_s="$2" extra_env="$3" want_phase="${4:-}"; shift 4 2>/dev/null || shift $#
    local out="$SHOT_DIR/$name.png"
    echo "-- $name（目标 phase=${want_phase:-任意}）"
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    env $(base_env) $extra_env xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" "$@" \
        >/dev/null 2>&1 || { echo "!! 启动失败：$name"; return 1; }
    if [ -n "$want_phase" ]; then
        if ! wait_phase "$want_phase" 30; then
            echo "!! 30s 内没等到 phase=$want_phase（$name）"
            return 1
        fi
        sleep 2   # 等 UI 指纹刷新（2s 节流）
    else
        sleep "$wait_s"
    fi
    local crash
    crash="$(xcrun simctl spawn "$UDID" log show --last 20s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
             | grep -c 'Terminating app due to uncaught exception')"
    if [ "${crash:-0}" != "0" ]; then
        echo "!! 运行崩溃：$name"
        return 1
    fi
    xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1 || { echo "!! 截图失败"; return 1; }
    ls -l "$out" | awk '{print "   " $5 " B  " $9}'
}
fail=0
# （真实路径）① 首启：没有任何上传配置、未连接 —— 真路径（无 demo 注入）
shot "01-first-open-unconfigured" 3 "SIMCTL_CHILD_ER1_SIM_REAL=0" "" || fail=$((fail+1))
# ② 已连接（模拟设备）·空闲
shot "02-connected-idle" 3 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0" "idle" || fail=$((fail+1))
# ③ 真回读 45%（SimEr1Transport 在 45% 处暂停泵数据）
shot "03-reading-45pct" 4 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 SIMCTL_CHILD_ER1_SIM_PAUSE_PCT=45" "" || fail=$((fail+1))
# ④ 真上传中（mock Worker 每个 PUT 延迟 1200ms）
shot "04-uploading" 3 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1" "" || fail=$((fail+1))
# ⑤ 真完成（回读→ingest→上传→落库）
shot "05-done" 14 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1" "done" || fail=$((fail+1))
# ⑥ 设置页（真路径，已配置 Worker/Token）
shot "06-settings" 4 "SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1" "" || fail=$((fail+1))
# ⑦ 等待 Wi-Fi（模拟蜂窝 + 仅 Wi-Fi 上传，闸门真生效）
shot "07-waiting-wifi" 5 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 SIMCTL_CHILD_ER1_SIM_WIFI_ONLY=1 SIMCTL_CHILD_ER1_SIM_NETWORK=cellular" "waiting_wifi" || fail=$((fail+1))
# ⑧ 阻断态（充电/线缆占用，真路径闸门）
shot "08-blocked-charging" 5 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 SIMCTL_CHILD_ER1_SIM_CHARGING=1" "blocked_charging" || fail=$((fail+1))
# ⑨ 大字号 AX5：记录页
shot "09-ax5-records" 4 "SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0" "" \
    -UIPreferredContentSizeCategoryName UICTContentSizeCategoryAccessibilityXXXL || fail=$((fail+1))
# ⑩ 大字号 AX5：设置页
shot "10-ax5-settings" 4 "SIMCTL_CHILD_ER1_SIM_OPEN_SETTINGS=1" "" \
    -UIPreferredContentSizeCategoryName UICTContentSizeCategoryAccessibilityXXXL || fail=$((fail+1))

echo "== 日志片段（真路径证据）=="
xcrun simctl spawn "$UDID" log show --last 3m --predicate 'process == "ER1RRBridge"' 2>/dev/null \
    | grep -E "sim\]|er1_sync|ingest|上传|LIST|Wi-Fi|reason=" | tail -14 || true

echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
echo "== 说明：01 为真实未配置态；02-06/08 走真实引擎+模拟设备+mock Worker；07 的蜂窝网络由模拟器环境模拟（真机由 NWPathMonitor 判定）=="
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ 真路径截图完成"
