#!/bin/bash
# =============================================================================
# xcodebuild_sim.sh —— XcodeGen 工程 → 模拟器 .app（截图 / 快速 UI 迭代用）
#
#   cargo build（aarch64-apple-ios-sim，可跳过）
#     → xcodegen generate → xcodebuild -sdk iphonesimulator -configuration Debug
#     → out/tech40/sim/ER1RRBridge.app → simctl install + launch
#
# 用法（Mac，仓库根）：
#   bash ios/toolchain/xcodebuild_sim.sh              # 编 + 装 + 起（带 demo 注入）
#   SIM_SKIP_CARGO=1 bash ios/toolchain/xcodebuild_sim.sh   # 复用已有 sim 静态库
#   bash ios/toolchain/xcodebuild_sim.sh --no-install # 只编，不动机器
#   bash ios/toolchain/xcodebuild_sim.sh --out-dir out/sim   # 换产物目录（旧 sim_build.sh 的约定）
#   TECH40_SIM_NAME="iPhone 18 Pro" TECH40_SIM_OS=27.0 bash ios/toolchain/xcodebuild_sim.sh
#   （本机 iPhone 18 Pro 的 runtime 是 iOS 27.0；脚本优先用 simctl 查到的 UDID，OS 只做兜底）
#
# Debug 配置自带 DEBUG=1（见 ios/project.yml 的 settings.configs.Debug）：
# v33/v34 的 demo 注入（ER1_DEMO_STATE / ER1_UX_LIVE_DEMO / UIDemoState / SimEr1Transport）
# 全在 #if DEBUG + TARGET_OS_SIMULATOR 里，和旧 sim_build.sh 的 -DDEBUG=1 等价。
#
# 截图：编完装完直接跑 `bash ios/toolchain/sim_shots_v35.sh`
# =============================================================================
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PROJECT_NAME="ER1RRBridge"
SCHEME="ER1RRBridge"
BUNDLE_ID="com.mgt.er1rrbridge"
CONFIG="Debug"
INSTALL=1
SIM_NAME="${TECH40_SIM_NAME:-iPhone 18 Pro}"
SIM_OS="${TECH40_SIM_OS:-27.0}"
OUTD="$ROOT/out/tech40"
SIM_OUT="$OUTD/sim"
DD="${TECH40_XCODE_DD_SIM:-$OUTD/DerivedData-sim}"

while [ $# -gt 0 ]; do
    case "$1" in
        --no-install) INSTALL=0; shift ;;
        --out-dir)    SIM_OUT="${2:-}"; shift 2 ;;
        -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "未知参数：$1（-h 看用法）" >&2; exit 2 ;;
    esac
done
[ -n "${SIM_OUT:-}" ] || SIM_OUT="$OUTD/sim"

echo "== 环境 =="
command -v xcodegen >/dev/null || { echo "!! 缺少 xcodegen（brew install xcodegen）" >&2; exit 2; }
echo "  xcodegen  : $(xcodegen --version | tr '\n' ' ')"
echo "  xcodebuild: $(xcodebuild -version | head -1)"
echo "  模拟器 SDK: $(xcrun --sdk iphonesimulator --show-sdk-version)"
echo "  目标机型  : $SIM_NAME / iOS $SIM_OS"

# ---------------------------------------------------------------- Rust 静态库（sim target）
SIM_LIB_DIR="$ROOT/rust/target/aarch64-apple-ios-sim/release"
if [ "${SIM_SKIP_CARGO:-0}" != "1" ]; then
    echo
    echo "== cargo build（aarch64-apple-ios-sim）=="
    SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
    TARGET="arm64-apple-ios16.0-simulator"
    export CC_aarch64_apple_ios_sim="$(xcrun --sdk iphonesimulator -f clang)"
    export CXX_aarch64_apple_ios_sim="$CC_aarch64_apple_ios_sim"
    export CFLAGS_aarch64_apple_ios_sim="-isysroot $SDK -target $TARGET"
    export CXXFLAGS_aarch64_apple_ios_sim="$CFLAGS_aarch64_apple_ios_sim"
    ( cd "$ROOT/rust" && CARGO_PROFILE_RELEASE_LTO=false \
        cargo build --release --offline --target aarch64-apple-ios-sim -p ecg-ffi -p ecg-ingest-ffi \
        || CARGO_NET_OFFLINE=false cargo build --release --target aarch64-apple-ios-sim -p ecg-ffi -p ecg-ingest-ffi ) \
        2>&1 | tail -6
else
    echo
    echo "== 跳过 cargo（SIM_SKIP_CARGO=1，复用 $SIM_LIB_DIR）=="
fi

ECG_LIB="${LEPU_ECG_FFI_LIB_SIM:-$SIM_LIB_DIR/libecg_ffi.a}"
INGEST_LIB="${LEPU_ECG_INGEST_FFI_LIB_SIM:-$SIM_LIB_DIR/libecg_ingest_ffi.a}"
for f in "$ECG_LIB" "$INGEST_LIB"; do
    [ -f "$f" ] || {
        echo "!! 缺少模拟器静态库：$f" >&2
        echo "   去掉 SIM_SKIP_CARGO=1 重跑，或先 cargo build --target aarch64-apple-ios-sim -p ecg-ffi -p ecg-ingest-ffi" >&2
        exit 2
    }
    echo "  $(basename "$f") : $(stat -f%z "$f") B"
done

# 同 xcodebuild_ipa.sh：把 .a 拷到只有 .a 的目录，避免 ld 在同一目录里挑到 .dylib
LIBS_DIR="$OUTD/ioslibs-sim"
rm -rf "$LIBS_DIR"
mkdir -p "$LIBS_DIR"
cp -f "$ECG_LIB" "$INGEST_LIB" "$LIBS_DIR/"
echo "  链接用副本: $LIBS_DIR"

# ---------------------------------------------------------------- 生成工程
echo
echo "== xcodegen generate =="
rm -rf "$ROOT/ios/$PROJECT_NAME.xcodeproj"
xcodegen generate --spec "$ROOT/ios/project.yml" --project "$ROOT/ios" --quiet
PROJ="$ROOT/ios/$PROJECT_NAME.xcodeproj"
[ -d "$PROJ" ] || { echo "!! xcodegen 没有产出 $PROJ" >&2; exit 2; }
echo "  $PROJ"

# ---------------------------------------------------------------- xcodebuild（simulator）
echo
echo "== xcodebuild（$CONFIG / iphonesimulator）=="
mkdir -p "$OUTD"
LOG="$OUTD/build-xcode-sim.log"
# 【坑】不要用 -destination "name=...,OS=..."：这台 Mac 上 iPhone 18 Pro 跑的是 iOS 27.0，
# 写死 27.1 会让 xcodebuild 匹配失败、退回 "My Mac" 目的地说「平台不匹配」。
# 直接从 simctl 拿 UDID，用 id= 指定，OS 版本自动跟随。
UDID="$(xcrun simctl list devices available | grep -F "$SIM_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
if [ -n "${UDID:-}" ]; then
    DEST="id=$UDID"
    echo "  目的地: $SIM_NAME（id=$UDID，OS 跟随该模拟器的 runtime）"
else
    DEST="platform=iOS Simulator,name=$SIM_NAME,OS=$SIM_OS"
    echo "  ⚠ simctl 里没找到 $SIM_NAME，退回名字匹配：$DEST"
fi
if ! xcodebuild \
        -project "$PROJ" \
        -scheme "$SCHEME" \
        -configuration "$CONFIG" \
        -sdk iphonesimulator \
        -destination "$DEST" \
        -derivedDataPath "$DD" \
        LIBRARY_SEARCH_PATHS="$LIBS_DIR $SIM_LIB_DIR" \
        CODE_SIGNING_ALLOWED=YES \
        CODE_SIGNING_REQUIRED=YES \
        CODE_SIGN_IDENTITY="-" \
        build >"$LOG" 2>&1; then
    echo "!! BUILD FAILED（完整日志 $LOG）" >&2
    grep -E "error:|BUILD FAILED" "$LOG" | head -30 >&2 || tail -40 "$LOG" >&2
    exit 1
fi
grep -E "^\*\* BUILD SUCCEEDED" "$LOG" | sed 's/^/  /'
echo "  日志: $LOG"

APP="$DD/Build/Products/$CONFIG-iphonesimulator/$PROJECT_NAME.app"
[ -d "$APP" ] || { echo "!! 没产出模拟器 app：$APP" >&2; exit 1; }

# 构建时间戳（同 xcodebuild_ipa.sh：ProcessInfoPlistFile 是最后一个任务，
# 只能在 xcodebuild 之后写，不能放 postBuildScripts）
STAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
/usr/libexec/PlistBuddy -c "Set :ER1BuildTime $STAMP" "$APP/Info.plist" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :ER1BuildTime string $STAMP" "$APP/Info.plist" 2>/dev/null \
    || echo "  ⚠ 写不进 ER1BuildTime"
echo "  ER1BuildTime = $STAMP"

# ---------------------------------------------------------------- 产物目录（截图脚本约定路径）
echo
echo "== 产物 =="
mkdir -p "$SIM_OUT"
rm -rf "$SIM_OUT/$PROJECT_NAME.app"
cp -R "$APP" "$SIM_OUT/$PROJECT_NAME.app"
APP="$SIM_OUT/$PROJECT_NAME.app"

# 模拟器真路径（ER1_SIM_REAL=1）要一份 .dat 样例；真机包不含它
SAMPLE_DAT="$ROOT/webble/samples/R20210930114104.dat"
if [ -f "$SAMPLE_DAT" ]; then
    cp -f "$SAMPLE_DAT" "$APP/ER1SimDat.dat"
    echo "  样例 dat: $APP/ER1SimDat.dat"
else
    echo "  ⚠ 缺样例 dat：$SAMPLE_DAT（ER1_SIM_REAL=1 的真路径截图会失败）"
fi
echo "  app: $APP"

# ---------------------------------------------------------------- 装 + 起
if [ "$INSTALL" = 0 ]; then
    echo
    echo "== 跳过安装（--no-install）=="
    echo "下一步：bash ios/toolchain/sim_shots_v35.sh"
    exit 0
fi

UDID="$(xcrun simctl list devices available | grep -F "$SIM_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "${UDID:-}" ] || { echo "!! 找不到模拟器：$SIM_NAME（xcrun simctl list devices available）" >&2; exit 2; }
echo
echo "== 安装到模拟器 $SIM_NAME ($UDID) =="
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || true
open -a Simulator --args -CurrentDeviceUDID "$UDID" >/dev/null 2>&1 || true
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl uninstall "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl install "$UDID" "$APP"
SIMCTL_CHILD_ER1_DEMO_STATE=v5 SIMCTL_CHILD_ER1_UX_LIVE_DEMO=1 \
    xcrun simctl launch "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
echo "  已安装并启动（demo 注入：ER1_DEMO_STATE=v5 ER1_UX_LIVE_DEMO=1）"
echo
echo "== 下一步 =="
echo "  bash ios/toolchain/sim_shots_v35.sh     # 3 张截图 → notes/assets/tech40-ux/v35/"
