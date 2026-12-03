#!/bin/bash
# =============================================================================
# tech40_mac_run.sh —— 在 **Mac 上** 跑 #40 端到端验收（不用真机、不签名装机）
#
# 前置：worktree 已同步到 Mac（Windows 侧用 scripts/tech40/sync_to_mac.ps1，
#       默认路径 ~/tech40-work）。
#
# 步骤：
#   1) host 构建 ecg-cli → 生成 6 产物的**基线**（ECG_COMPUTED_AT_MS 固定 computed_at）
#   2) host 构建 ecg-ingest-ffi 静态库（crate 未交付则跳过并记录）
#   3) 起 mock_worker.py（8787）+ 跑 mock_worker 自测
#   4) 编译 mule（同一份 ios/app 源码 + C 引擎 + FFI）
#   5) 跑 4 轮：无故障 / 断连续传 / 丢 3 响应 / chunk 越界+重复
#   6) 对 ios/app 新文件做 iPhoneOS SDK 语法检查（clang -fsyntax-only）
#   7) 汇总（任一步失败 → 退出码非 0）
#
# 日志全部落在 <work>/out/tech40/*.log。
# =============================================================================
set -uo pipefail

WORK="${1:-$HOME/tech40-work}"
cd "$WORK" || { echo "!! worktree 不存在: $WORK" >&2; exit 2; }

LOGD="$WORK/out/tech40"
mkdir -p "$LOGD"
PIN=1792246840000
SAMPLE="$WORK/webble/samples/R20210930114104.dat"
RID=R20210930114104
PORT=8787
FAILS=0
declare -a FAILED_STEPS=()

step() { echo; echo "================ $* ================"; }
fail() { echo "!! FAIL: $*"; FAILS=$((FAILS + 1)); FAILED_STEPS+=("$*"); }

step "0) 环境"
echo "worktree: $WORK"
xcodebuild -version 2>&1 | head -2
rustc --version 2>&1
python3 --version 2>&1
[ -f "$SAMPLE" ] || { echo "!! 样本不存在: $SAMPLE" >&2; exit 2; }
echo "样本: $SAMPLE ($(stat -f%z "$SAMPLE") B)  rid=$RID"

# ---------------------------------------------------------------------------
step "1) host 构建 ecg-cli（产物基线）"
CARGO_OFFLINE="--offline"
if ! ( cd rust && cargo build --release --offline -p ecg-cli ) >"$LOGD/build_ecgcli.log" 2>&1; then
    echo "  --offline 失败，重试联网（若 Mac 无网则这里必然失败）"
    if ! ( cd rust && cargo build --release -p ecg-cli ) >>"$LOGD/build_ecgcli.log" 2>&1; then
        fail "ecg-cli 构建失败（见 $LOGD/build_ecgcli.log）"
        tail -20 "$LOGD/build_ecgcli.log"
    fi
fi
ECGCLI="$WORK/rust/target/release/ecg-cli"
REF="$LOGD/ref-$RID"
if [ -x "$ECGCLI" ]; then
    rm -rf "$REF"
    echo "  ecg-cli 生成基线：ECG_COMPUTED_AT_MS=$PIN"
    if ECG_COMPUTED_AT_MS=$PIN "$ECGCLI" "$SAMPLE" --rid "$RID" --out "$REF" >"$LOGD/ecgcli.log" 2>&1; then
        echo "  ✓ 基线产物 $(find "$REF" -type f | wc -l | tr -d ' ') 个"
        find "$REF" -type f -exec shasum -a 256 {} \; | sed "s#$WORK/##" | tee "$LOGD/ref-sha256.txt"
    else
        fail "ecg-cli 跑基线失败"
        tail -20 "$LOGD/ecgcli.log"
    fi
else
    fail "没有 ecg-cli 可执行文件"
fi

# ---------------------------------------------------------------------------
step "2) host 构建 ecg-ingest-ffi（M1，可能尚未交付）"
if [ -d rust/ecg-ingest-ffi ]; then
    if ( cd rust && CARGO_PROFILE_RELEASE_LTO=false cargo build --release --offline -p ecg-ingest-ffi ) \
        >"$LOGD/build_ffi.log" 2>&1; then
        echo "  ✓ $(ls -l rust/target/release/libecg_ingest_ffi.a | awk '{print $5" B"}')"
    else
        tail -20 "$LOGD/build_ffi.log"
        fail "ecg-ingest-ffi 构建失败"
    fi
else
    echo "  !! rust/ecg-ingest-ffi 尚未出现 → mule 用 vendor/ffi_stub.c（只能跑 --sync-only）"
fi

# ---------------------------------------------------------------------------
step "3) mock Worker"
pkill -f "mock_worker.py" 2>/dev/null && sleep 0.3
python3 scripts/tech40/mock_worker.py --port "$PORT" >"$LOGD/mock_worker.log" 2>&1 &
MOCK_PID=$!
for i in $(seq 1 50); do
    if python3 - "$PORT" <<'PY' >/dev/null 2>&1
import sys, urllib.request
urllib.request.urlopen("http://127.0.0.1:%s/__health" % sys.argv[1], timeout=1).read()
PY
    then break; fi
    sleep 0.1
done
echo "  mock worker pid=$MOCK_PID :$PORT（日志 $LOGD/mock_worker.log）"

echo "  -- mock_worker 自测（独立端口 8799，用标准库 http.client）"
if python3 scripts/tech40/mock_worker_selftest.py --port 8799 >"$LOGD/mock_selftest.log" 2>&1; then
    echo "  ✓ 自测通过（$(grep -c '  ok ' "$LOGD/mock_selftest.log") 条断言）"
else
    fail "mock_worker 自测失败（见 $LOGD/mock_selftest.log）"
    tail -20 "$LOGD/mock_selftest.log"
fi

# ---------------------------------------------------------------------------
step "4) 编译 mule"
if bash ios/toolchain/mule/build_mule.sh >"$LOGD/build_mule.log" 2>&1; then
    echo "  ✓ $(ls -l ios/toolchain/mule/build/mule | awk '{print $5" B"}')"
else
    fail "mule 编译失败"
    tail -40 "$LOGD/build_mule.log"
fi
MULE="$WORK/ios/toolchain/mule/build/mule"

reset_mock() {
    python3 - "$PORT" <<'PY' >/dev/null 2>&1
import sys, urllib.request
req = urllib.request.Request("http://127.0.0.1:%s/__reset" % sys.argv[1], method="POST")
urllib.request.urlopen(req, timeout=2).read()
PY
}
dump_state() {
    python3 - "$PORT" >"$1" 2>&1 <<'PY'
import json, sys, urllib.request
st = json.loads(urllib.request.urlopen("http://127.0.0.1:%s/__state" % sys.argv[1], timeout=5).read())
print("put_count=%d commit_count=%d" % (st["put_count"], st["commit_count"]))
for p in st["puts"]:
    print("  PUT %-8s %-9s ct_ok=%-5s %s" % (p["layer"], "%d B" % p["size"], p["content_type_ok"], p["key"]))
    print("       etag=%s raw=%s" % (p["etag"], p["raw_request_path"]))
# /__state 的 commits 是 commit body（{record, files}）；record_id 在 commit_meta 里
for meta, c in zip(st.get("commit_meta", []), st["commits"]):
    rec = c.get("record", {})
    print("  COMMIT rid=%s files=%d n_samples=%s signal_version=%s source=%s" %
          (meta.get("rid"), len(c.get("files", [])), rec.get("n_samples"),
           rec.get("signal_version"), rec.get("source")))
    for f in c.get("files", []):
        print("    file layer=%-8s tbl=%-14s bytes=%-9s rows=%-8s version=%-6s etag=%s" %
              (f["layer"], str(f["tbl"]), str(f["bytes"]), str(f["rows"]), str(f["version"]), str(f["etag"])))
PY
}

# ---------------------------------------------------------------------------
step "5) mule 端到端 ×5（无故障 + BLE 3 组 + 上传半截 1 组）"
if [ -x "$MULE" ]; then
    for fault in none disconnect drop chunk upload; do
        echo
        echo "---- fault=$fault ----"
        reset_mock
        OUTD="$LOGD/mule-$fault"
        if "$MULE" --dat "$SAMPLE" --rid "$RID" --chunk 2048 \
                   --out "$OUTD" --worker "http://127.0.0.1:$PORT" \
                   --fault "$fault" --ref-dir "$REF" \
                   --computed-at-ms "$PIN" --timeout 240 >"$LOGD/mule-$fault.log" 2>&1; then
            echo "  ✓ 全部断言通过（$(grep -c '^\[mule\] PASS' "$LOGD/mule-$fault.log") 条）"
        else
            echo "  !! 断言失败，出错行："
            grep -E '^\[mule\] (FAIL|!!)' "$LOGD/mule-$fault.log" | head -20
            fail "mule fault=$fault 未通过"
        fi
        tail -25 "$LOGD/mule-$fault.log"
        dump_state "$LOGD/state-$fault.txt"
        echo "  /__state 摘要（$LOGD/state-$fault.txt）："
        sed 's/^/    /' "$LOGD/state-$fault.txt" | head -20
    done
else
    fail "mule 不存在，跳过端到端"
fi

# ---------------------------------------------------------------------------
step "6) iOS 目标语法检查（iPhoneOS SDK，不签名不装机）"
SDK="$(xcrun --sdk iphoneos --show-sdk-path 2>/dev/null || true)"
echo "  SDK: $SDK"
if [ -n "$SDK" ] && [ -d "$SDK" ]; then
    INC_FFI="$WORK/rust/ecg-ingest-ffi/include"
    [ -f "$INC_FFI/ecg_ingest_ffi.h" ] || INC_FFI="$WORK/ios/toolchain/mule/vendor"
    SYNTAX_OK=0
    for f in SyncStore Er1FileSyncAdapter IngestRunner Uploader; do
        if clang -fsyntax-only -fobjc-arc -isysroot "$SDK" -target arm64-apple-ios14.0 \
                 -Wall -Wextra -Wno-unused-parameter \
                 -I ios/app -I ios/core -I "$INC_FFI" -I ios/toolchain/mule/vendor \
                 "ios/app/$f.m" >"$LOGD/syntax-$f.log" 2>&1; then
            echo "  ✓ $f.m"
            SYNTAX_OK=$((SYNTAX_OK + 1))
        else
            echo "  ✗ $f.m（$LOGD/syntax-$f.log）"
            tail -20 "$LOGD/syntax-$f.log"
            fail "iOS 语法检查失败: $f.m"
        fi
    done
    echo "  语法检查通过 $SYNTAX_OK/4"
    # 记录一条完整命令，报告里可直接引用
    echo "clang -fsyntax-only -fobjc-arc -isysroot $SDK -target arm64-apple-ios14.0 \\" \
         "-I ios/app -I ios/core -I $INC_FFI ios/app/Uploader.m" | tee "$LOGD/syntax-command.txt"
else
    fail "拿不到 iPhoneOS SDK"
fi

# ---------------------------------------------------------------------------
step "7) 汇总"
if [ "$FAILS" -eq 0 ]; then
    echo "✅ 全部通过（0 失败）"
    RC=0
else
    echo "❌ 失败 $FAILS 项："
    for s in "${FAILED_STEPS[@]}"; do echo "   - $s"; done
    RC=1
fi
echo "日志目录: $LOGD"
ls -la "$LOGD" | sed 's/^/  /'
kill "$MOCK_PID" 2>/dev/null || true
exit "$RC"
