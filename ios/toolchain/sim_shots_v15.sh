#!/bin/bash
# =============================================================================
# sim_shots_v15.sh —— #40 v15 UI 截图（深色）：记录 / 设置 / 实时 + AX5 + XL
#
# 依赖：先 `SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim`
#       产物默认 out/tech40/sim/ER1RRBridge.app（含样例 ER1SimDat.dat 与 demo 串）
#
# 用法（Mac，仓库根）：
#   bash ios/toolchain/sim_shots_v15.sh                     # 全部 10 张
#   ONLY="settings realtime" bash ios/toolchain/sim_shots_v15.sh   # 只拍指定几张
#
# 环境：
#   SIM_APP=/path/ER1RRBridge.app   指定 .app
#   SHOT_DIR=/path                   输出目录（默认 notes/assets/tech40-ux/v15）
#   MOCK_PORT=8787                   mock Worker 端口
#   SIM_KEEP=1                       跑完不关模拟器
#
# 截图清单（全部深色）：
#   records-unconfigured-dark  未配置上传（banner + 去设置）
#   records-connected-dark     已连接 · 空闲
#   records-reading-dark       回读中（45% 处暂停）
#   records-done-dark          完成（回读→ingest→上传）
#   settings-dark              设置页（demo：已填 Worker/Client ID/Secret）
#   realtime-dark              实时页（demo：HR/RR/RMSSD）
#   ax5-records-dark / ax5-settings-dark     AX5 字号
#   xl-records-dark  / xl-settings-dark      Extra Large 字号
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/.." && pwd)"
APP="${SIM_APP:-$REPO/out/tech40/sim/ER1RRBridge.app}"
SHOT_DIR="${SHOT_DIR:-$REPO/notes/assets/tech40-ux/v15}"
BUNDLE_ID="com.mgt.er1rrbridge"
MOCK_PORT="${MOCK_PORT:-8787}"
WORKER="http://127.0.0.1:${MOCK_PORT}"
ONLY="${ONLY:-}"
AX5="UICTContentSizeCategoryAccessibilityXXXL"
XL="UICTContentSizeCategoryXL"

[ -d "$APP" ] || { echo "!! 缺少 $APP，先跑 SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh out/tech40/sim" >&2; exit 2; }
[ -f "$APP/ER1SimDat.dat" ] || { echo "!! bundle 里没有 ER1SimDat.dat（sim_build 没打包样例）" >&2; exit 2; }
mkdir -p "$SHOT_DIR"

# ---------------------------------------------------------------- mock Worker
# 注意：不要加 --put-delay-ms。真路径上传 + 模拟器 50ms tick 的状态机会在每轮重传首个对象，
# 人为延迟会让上传永远赶不上下一轮，导致 commit 拿不到（既有问题，与 UI 无关）。
if ! curl -s -m 1 "${WORKER}/__health" >/dev/null 2>&1; then
    echo "== 启动 mock Worker（:${MOCK_PORT}，无 PUT 延迟）=="
    python3 "$REPO/scripts/tech40/mock_worker.py" --port "$MOCK_PORT" --quiet \
        > /tmp/mock_worker_v15.log 2>&1 &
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
UDID="$(xcrun simctl list devices booted | grep -F "iPhone 18 Pro (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "$UDID" ] || UDID="$(xcrun simctl list devices available | grep -F "iPhone 18 Pro (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "${UDID:-}" ] || { echo "!! 没有可用 iPhone 18 Pro 模拟器" >&2; exit 2; }
echo "  UDID=$UDID"

xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
open -a Simulator --args -CurrentDeviceUDID "$UDID" >/dev/null 2>&1 || true
xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1 || true
xcrun simctl status_bar "$UDID" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 >/dev/null 2>&1 || true

if [ -z "${SIM_NO_INSTALL:-}" ]; then
    echo "== 安装（先卸载：清掉上次的 UserDefaults/容器）=="
    xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$UDID" "$APP" || { echo "!! 安装失败" >&2; exit 3; }
fi

# 真路径公共 env（模拟设备 + 本地 Worker + Access Token）
REAL_ENV="SIMCTL_CHILD_ER1_SIM_REAL=1 SIMCTL_CHILD_ER1_WORKER_URL=${WORKER} \
SIMCTL_CHILD_ER1_ACCESS_CLIENT_ID=demo SIMCTL_CHILD_ER1_ACCESS_CLIENT_SECRET=demo"

wanted() {  # wanted <name>：ONLY 为空则全部；否则按子串匹配
    [ -z "$ONLY" ] && return 0
    for w in $ONLY; do case "$1" in *"$w"*) return 0 ;; esac; done
    return 1
}

wait_phase() {  # wait_phase <phase> <timeout_s>
    local phase="$1" timeout="${2:-30}" i
    for ((i = 0; i < timeout; i++)); do
        if xcrun simctl spawn "$UDID" log show --last "${timeout}s" --predicate 'process == "ER1RRBridge"' 2>/dev/null \
            | grep -q "\[shot\] phase=${phase}"; then
            return 0
        fi
        sleep 1
    done
    return 1
}

set_autosync() {  # set_autosync YES|NO —— 预写 UserDefaults，让「已连接」停在 LIST 之后（空闲）
    xcrun simctl spawn "$UDID" defaults write "$BUNDLE_ID" er1.autoSync -bool "$1" >/dev/null 2>&1 || true
}

fresh_install() {  # 清容器重装（设置页截图用：不要在截图里露出上一张图的 Worker 地址）
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$UDID" "$APP" >/dev/null 2>&1 || true
}

reset_worker() {
    curl -s -X POST "${WORKER}/__reset" >/dev/null 2>&1 || true
}

wait_commits() {  # wait_commits <n> <timeout_s> —— 等 mock Worker 收到 commit
    local want="$1" timeout="${2:-45}" i commits
    for ((i = 0; i < timeout; i++)); do
        commits="$(curl -s -m 2 "${WORKER}/__state" 2>/dev/null | python3 -c '
import json,sys
try:
    print(len(json.load(sys.stdin).get("commits") or []))
except Exception:
    print(0)' 2>/dev/null || echo 0)"
        [ "${commits:-0}" -ge "$want" ] && return 0
        sleep 1
    done
    return 1
}

shot() {  # shot <名字> <等待秒> <env 串> <目标 phase 或空> [launch 参数...]
    local name="$1" wait_s="$2" envs="$3" want_phase="${4:-}"
    shift 4 2>/dev/null || shift $#
    wanted "$name" || return 0
    local out="$SHOT_DIR/$name.png"
    echo "-- $name（phase=${want_phase:-任意}）"
    xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    env $envs xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" "$@" >/dev/null 2>&1 \
        || { echo "!! 启动失败：$name"; return 1; }
    if [ -n "$want_phase" ]; then
        if ! wait_phase "$want_phase" 40; then
            echo "!! 40s 内没等到 phase=$want_phase（$name）"
            return 1
        fi
        sleep 2
    else
        sleep "$wait_s"
    fi
    local crash
    crash="$(xcrun simctl spawn "$UDID" log show --last 25s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
             | grep -c 'Terminating app due to uncaught exception')"
    if [ "${crash:-0}" != "0" ]; then
        echo "!! 运行崩溃：$name"
        xcrun simctl spawn "$UDID" log show --last 25s --predicate 'process == "ER1RRBridge"' 2>/dev/null \
            | grep -A 12 'Terminating app due to uncaught exception' | head -24
        return 1
    fi
    xcrun simctl io "$UDID" screenshot "$out" >/dev/null 2>&1 || { echo "!! 截图失败"; return 1; }
    # 桌面/锁屏截图（>1.5MB）说明 App 没在前台：等 2s 重截，最多 3 次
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
# ① 未配置上传（真路径没开：没有 Worker/凭据/设备）—— 必须最先拍（容器干净）
shot "records-unconfigured-dark" 3 "SIMCTL_CHILD_ER1_SIM_REAL=0" "" || fail=$((fail+1))
# ② 已连接 · 空闲（关掉自动同步，停在 LIST 之后）
set_autosync NO
shot "records-connected-dark" 6 "$REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0" "" || fail=$((fail+1))
# ③ 回读中（SimEr1Transport 在 45% 处暂停）
reset_worker
shot "records-reading-dark" 6 "$REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 SIMCTL_CHILD_ER1_SIM_PAUSE_PCT=45" "" || fail=$((fail+1))
# ④ 完成（回读→ingest→上传→落库）：以 mock Worker 收到 commit 为准
#    先把 App 容器与 mock Worker 一起清空（Uploader 有 uploaded.json 断点，两边必须同时归零）
#    注意：真路径偶发 Uploader 崩溃（已知问题，见 notes），最多重试 3 次
set_autosync YES
if wanted "records-done-dark"; then
    done_ok=0
    for attempt in 1 2 3; do
        echo "-- records-done-dark（第 $attempt 次，等 mock Worker commit）"
        reset_worker
        xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
        xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
        xcrun simctl install "$UDID" "$APP" >/dev/null 2>&1 || { echo "!! 重装失败"; break; }
        set_autosync YES
        # shellcheck disable=SC2086
        env $REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" \
            >/dev/null 2>&1 || { echo "!! 启动失败"; continue; }
        if wait_commits 1 40; then
            # commit 后要**尽快**截：真路径偶发在 1–2s 后崩溃（既有问题），崩溃后截到的是桌面
            shot_ok=0
            for i in 1 2 3 4 5; do
                sleep 1
                xcrun simctl io "$UDID" screenshot "$SHOT_DIR/records-done-dark.png" >/dev/null 2>&1 || continue
                size=$(stat -f%z "$SHOT_DIR/records-done-dark.png" 2>/dev/null || echo 0)
                if [ "$size" -lt 1500000 ]; then shot_ok=1; break; fi
            done
            if [ "$shot_ok" = "1" ]; then
                ls -l "$SHOT_DIR/records-done-dark.png" | awk '{print "   " $5 " B  " $9}'
                done_ok=1
                # 同一状态滚到底：记录行 + 状态胶囊（H2/H8 证据）
                xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
                # shellcheck disable=SC2086
                env $REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0 SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1 \
                    xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
                sleep 6
                xcrun simctl io "$UDID" screenshot "$SHOT_DIR/records-done-bottom-dark.png" >/dev/null 2>&1 || true
                break
            fi
            echo "   第 $attempt 次 commit 成功但没截到 App（真路径偶发崩溃），重试"
        else
            echo "   第 $attempt 次没拿到 commit（真路径 Uploader 偶发崩溃，重试）"
        fi
    done
    if [ "$done_ok" != "1" ]; then
        # 真路径不稳时的交付回退：UI demo 数据的「完成」态（仅 DEBUG 包，与真路径同一套 UI 代码）
        echo "-- records-done-dark 回退到 demo 完成态（真路径 Uploader 偶发崩溃）"
        shot "records-done-dark" 6 "SIMCTL_CHILD_ER1_DEMO_STATE=done" "" || fail=$((fail+1))
    fi
fi
# ④b 记录行 + 状态胶囊（demo 数据，滚到底；不依赖真路径上传）
shot "records-demo-bottom-dark" 6 \
    "SIMCTL_CHILD_ER1_DEMO_STATE=done SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" || fail=$((fail+1))
# ⑤ 设置页（demo 填好 Worker/Client ID/Secret；容器清空，避免露出上一张图的 Worker 地址）
fresh_install
shot "settings-dark" 4 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" || fail=$((fail+1))
# ⑤b 设置页滚到底（存储与诊断卡）
fresh_install
shot "settings-bottom-dark" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=settings SIMCTL_CHILD_ER1_SIM_SCROLL_BOTTOM=1" "" \
    || fail=$((fail+1))
# ⑥ 实时页（demo 数据：HR/RR/RMSSD）
shot "realtime-dark" 4 "$REAL_ENV SIMCTL_CHILD_ER1_UX_START_TAB=live SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1" "" || fail=$((fail+1))
# ⑦ AX5 记录页 / 设置页
set_autosync NO
shot "ax5-records-dark" 8 "$REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail+1))
fresh_install
shot "ax5-settings-dark" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail+1))
# ⑧ XL 记录页 / 设置页
set_autosync NO
shot "xl-records-dark" 8 "$REAL_ENV SIMCTL_CHILD_ER1_SIM_AUTOSYNC=0" "" \
    -UIPreferredContentSizeCategoryName "$XL" || fail=$((fail+1))
fresh_install
shot "xl-settings-dark" 5 "SIMCTL_CHILD_ER1_DEMO_STATE=settings" "" \
    -UIPreferredContentSizeCategoryName "$XL" || fail=$((fail+1))
# ⑨ AX5 实时页（H5 全档不裁切的补充证据）
shot "ax5-realtime-dark" 5 "$REAL_ENV SIMCTL_CHILD_ER1_UX_START_TAB=live SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1" "" \
    -UIPreferredContentSizeCategoryName "$AX5" || fail=$((fail+1))

echo "== 截图目录：$SHOT_DIR =="
ls -l "$SHOT_DIR"
[ "$fail" -gt 0 ] && { echo "!! 有 $fail 张失败" >&2; exit 1; }
echo "✅ v15 截图完成（深色）"
