#!/bin/bash
# =============================================================================
# tech40_ux_evidence.sh —— 真路径「端到端」证据采集（模拟器 + mock Worker）
#
# 做一次真实链路：SimEr1Transport(er1_sim) → C 引擎 → .dat → IngestRunner(FFI)
#   → Uploader → mock Worker(127.0.0.1:8787)，并把
#   * 记录页截图（含真实 RID）
#   * /__state 快照（worker-state.json）
#   * App 容器里的 ingest/<rid>/{manifest.json, artifacts/…}、.dat、state.json
# 落到 notes/assets/tech40-ux/ 与 <repo>/out/tech40/ux-real/。
#
# 用法（Mac，仓库根）：bash ios/toolchain/tech40_ux_evidence.sh
# =============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUNDLE_ID="com.mgt.er1rrbridge"
PORT="${MOCK_PORT:-8787}"
WORKER="http://127.0.0.1:${PORT}"
OUT="$REPO/out/tech40/ux-real"
SHOTDIR="$REPO/notes/assets/tech40-ux"
mkdir -p "$OUT" "$SHOTDIR"

UDID=""
for cand in "iPhone 16 Pro" "iPhone 16" "iPhone 17" "iPhone 15 Pro" "iPhone 15"; do
    UDID="$(xcrun simctl list devices available | grep -F "$cand (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
    [ -n "$UDID" ] && break
done
[ -n "$UDID" ] || { echo "!! 没有可用模拟器" >&2; exit 2; }
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
echo "device=$UDID"

echo "== mock Worker（无延迟）=="
pkill -f "mock_worker.py --port ${PORT}" 2>/dev/null
python3 "$REPO/scripts/tech40/mock_worker.py" --port "$PORT" --quiet > /tmp/ux-evidence-worker.log 2>&1 &
WPID=$!
trap 'kill "$WPID" 2>/dev/null' EXIT
sleep 1.2
curl -s -m 2 "${WORKER}/__health" >/dev/null || { echo "!! worker 起不来" >&2; exit 2; }
curl -s -X POST "${WORKER}/__reset" >/dev/null

echo "== 清 App 数据并安装（先 erase 模拟器，避免历史授权弹窗/旧数据）=="
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true
xcrun simctl erase "$UDID" >/dev/null 2>&1 || true
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
xcrun simctl ui "$UDID" appearance dark >/dev/null 2>&1 || true
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl install "$UDID" "$REPO/out/sim/ER1RRBridge.app" || exit 3

echo "== 真路径启动（ER1_SIM_REAL=1 + AUTOSYNC）=="
SIMCTL_CHILD_ER1_SIM_REAL=1 \
SIMCTL_CHILD_ER1_SIM_AUTOSYNC=1 \
SIMCTL_CHILD_ER1_WORKER_URL="${WORKER}" \
SIMCTL_CHILD_ER1_ACCESS_CLIENT_ID=demo \
SIMCTL_CHILD_ER1_ACCESS_CLIENT_SECRET=demo \
    xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" >/dev/null || exit 4

echo "== 等待 commit（最多 40s）=="
ok=0
for i in $(seq 1 40); do
    st="$(curl -s -m 2 "${WORKER}/__state" || true)"
    commits="$(printf '%s' "$st" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin); print(len(d.get("commits") or []))
except Exception:
    print(0)' 2>/dev/null || echo 0)"
    [ "${commits:-0}" -ge 1 ] && { ok=1; break; }
    sleep 1
done
sleep 4   # 等上传完成后的 UI 稳定（phase==done）再截
xcrun simctl io "$UDID" screenshot "$SHOTDIR/11-real-done.png" >/dev/null 2>&1 || true
xcrun simctl io "$UDID" screenshot "$OUT/real-done.png" >/dev/null 2>&1 || true

echo "== 采集 /__state =="
curl -s -m 3 "${WORKER}/__state" > "$OUT/worker-state.json" || true
printf '%s\n' "$st" > "$OUT/worker-state-final.json" 2>/dev/null || true

echo "== 采集 App 容器（.dat / ingest / state.json）=="
CONT="$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data 2>/dev/null || true)"
echo "container=$CONT"
if [ -n "$CONT" ] && [ -d "$CONT/Documents/er1sync" ]; then
    rm -rf "$OUT/er1sync"
    cp -R "$CONT/Documents/er1sync" "$OUT/er1sync"
    find "$OUT/er1sync" -maxdepth 4 -print | head -40
fi

echo "== 摘要 =="
python3 - "$OUT/worker-state.json" <<'PY'
import json,sys
try:
    d=json.load(open(sys.argv[1]))
except Exception as e:
    print("state 读取失败:", e); raise SystemExit(0)
puts=d.get("puts") or []
commits=d.get("commits") or []
print("put_count=%d commit_count=%d" % (len(puts), len(commits)))
for p in puts[:8]:
    print("  PUT %-9s %8s B  %s" % (p.get("layer"), p.get("bytes"), p.get("key")))
for c in commits[:1]:
    print("  COMMIT rid=%s files=%d" % ((c.get("record") or {}).get("rid"), len(c.get("files") or [])))
print("fault_fired=%d" % len(d.get("fault_fired") or []))
PY
echo "== 证据目录：$OUT =="
ls -l "$OUT" | head -12
echo "== 截图：$SHOTDIR/11-real-done.png =="
ls -l "$SHOTDIR/11-real-done.png" 2>/dev/null
[ "$ok" = "1" ] && echo "✅ 真路径端到端完成（含 commit 证据）" || { echo "!! 40s 内没等到 commit" >&2; exit 5; }
