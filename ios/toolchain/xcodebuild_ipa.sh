#!/bin/bash
# =============================================================================
# xcodebuild_ipa.sh —— XcodeGen 工程 → 未签名 device IPA（#40 v35 新增路径）
#
#   xcodegen generate  →  xcodebuild (Release/iphoneos, CODE_SIGNING_ALLOWED=NO)
#                      →  组 Payload/ER1RRBridge.app → out/tech40/ER1RRBridge-xcode-<n>.ipa
#
# 用法（Mac，仓库根目录；在任意目录也行，脚本自己 cd 到仓库根）：
#   bash ios/toolchain/xcodebuild_ipa.sh
#   bash ios/toolchain/xcodebuild_ipa.sh --demo          # DEBUG=1（含 UIDemoState/demo 钩子）
#   bash ios/toolchain/xcodebuild_ipa.sh --out /tmp/x.ipa
#   bash ios/toolchain/xcodebuild_ipa.sh --config Debug
#
# 环境变量：
#   LEPU_ECG_FFI_LIB         覆盖 libecg_ffi.a（默认 $HOME/lepu-work/rust/target/aarch64-apple-ios/release/）
#   LEPU_ECG_INGEST_FFI_LIB  覆盖 libecg_ingest_ffi.a（默认 <repo>/rust/target/aarch64-apple-ios/release/）
#   TECH40_XCODE_DD          覆盖 DerivedData 目录
#
# 产出之后（由维护者 / 装机脚本做，本脚本不签名、不装真机）：
#   bash ~/taobao-cert/resign.sh out/tech40/ER1RRBridge-xcode-<n>.ipa out/tech40/…-signed.ipa
#   xcrun devicectl device install app --device <UDID> <解包后的 ER1RRBridge.app>
#
# 与旧 clang 链（ios/app/build_local.sh → ios/toolchain/build_ipa.sh）的差别：
#   * Swift 由 xcodebuild 原生编译（不再手工 swiftc + libtool 打 libER1Swift.a）；
#     bridging header 仍是 ios/app/ER1Bridging.h。
#   * Info.plist 由 Xcode 的 ProcessInfoPlistFile 处理（MinimumOSVersion / DT* /
#     CFBundleSupportedPlatforms 由 Xcode 按 IPHONEOS_DEPLOYMENT_TARGET 写入）。
#   * 产物多一份 dSYM（DWARF-with-dSYM），旧链是 -g0 无符号表。
#   * 不 ad-hoc 签名（CODE_SIGNING_ALLOWED=NO），与旧链一致，交给 resign.sh。
# =============================================================================
set -euo pipefail

# 非交互 ssh 不会读 login profile：Homebrew 的 xcodegen 在 /opt/homebrew/bin
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PROJECT_NAME="ER1RRBridge"
SCHEME="ER1RRBridge"
BUNDLE_ID="com.mgt.er1rrbridge"
CONFIG="Release"
DEMO=0
OUT=""
OUTD="$ROOT/out/tech40"
DD="${TECH40_XCODE_DD:-$OUTD/DerivedData}"

usage() { sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
    case "$1" in
        --demo)      DEMO=1; shift ;;
        --config)    CONFIG="${2:-}"; shift 2 ;;
        -o|--out)    OUT="${2:-}"; shift 2 ;;
        -h|--help)   usage; exit 0 ;;
        *) echo "未知参数：$1（-h 看用法）" >&2; exit 2 ;;
    esac
done

echo "== 环境 =="
for tool in xcodegen xcodebuild xcrun plutil otool lipo zip unzip; do
    command -v "$tool" >/dev/null 2>&1 || { echo "!! 缺少 $tool" >&2; exit 2; }
done
echo "  xcodegen  : $(xcodegen --version | tr '\n' ' ')"
echo "  xcodebuild: $(xcodebuild -version | head -1)  ($(xcodebuild -version | sed -n 's/^Build version //p'))"
echo "  iOS SDK   : $(xcrun --sdk iphoneos --show-sdk-version) @ $(xcrun --sdk iphoneos --show-sdk-path)"
echo "  仓库根    : $ROOT"
echo "  配置      : $CONFIG$([ "$DEMO" = 1 ] && echo " + DEBUG=1（demo）")"

# ---------------------------------------------------------------- Rust 静态库
echo
echo "== Rust 静态库 =="
ECG_LIB="${LEPU_ECG_FFI_LIB:-$HOME/lepu-work/rust/target/aarch64-apple-ios/release/libecg_ffi.a}"
INGEST_LIB="${LEPU_ECG_INGEST_FFI_LIB:-$ROOT/rust/target/aarch64-apple-ios/release/libecg_ingest_ffi.a}"
for f in "$ECG_LIB" "$INGEST_LIB"; do
    [ -f "$f" ] || {
        echo "!! 找不到静态库：$f" >&2
        echo "   先编：cd rust && CARGO_PROFILE_RELEASE_LTO=false cargo build --release --target aarch64-apple-ios -p ecg-ffi -p ecg-ingest-ffi" >&2
        exit 2
    }
    echo "  $(basename "$f") : $f ($(stat -f%z "$f") B)"
done

# 【坑】rust 的 release 目录里同时有 libecg_ingest_ffi.dylib，ld64 在同一个 -L 目录里
# 会优先挑 dylib → 链接报 "mis-aligned LINKEDIT string pool"。
# 把两份 .a 复制到一个**只有 .a** 的目录，并让它在 LIBRARY_SEARCH_PATHS 里排第一
# （见 ios/project.yml 的 LIBRARY_SEARCH_PATHS 第一项）。
LIBS_DIR="$OUTD/ioslibs"
rm -rf "$LIBS_DIR"
mkdir -p "$LIBS_DIR"
cp -f "$ECG_LIB" "$INGEST_LIB" "$LIBS_DIR/"
echo "  链接用副本: $LIBS_DIR（只有 .a，避免 ld 误选 .dylib）"

# ---------------------------------------------------------------- 生成工程
echo
echo "== xcodegen generate =="
# 生成物不入库：每次先删干净，避免上一版残留的 scheme / xcuserdata 干扰
rm -rf "$ROOT/ios/$PROJECT_NAME.xcodeproj"
xcodegen generate --spec "$ROOT/ios/project.yml" --project "$ROOT/ios" --quiet
PROJ="$ROOT/ios/$PROJECT_NAME.xcodeproj"
[ -d "$PROJ" ] || { echo "!! xcodegen 没有产出 $PROJ" >&2; exit 2; }
[ -f "$PROJ/xcshareddata/xcschemes/$SCHEME.xcscheme" ] || {
    echo "!! scheme $SCHEME 没生成（project.yml 的 schemes 段）" >&2
    exit 2
}
echo "  $PROJ"

# ---------------------------------------------------------------- xcodebuild
echo
echo "== xcodebuild（$CONFIG / iphoneos / 未签名）=="
mkdir -p "$OUTD"
LOG="$OUTD/build-xcode-$CONFIG.log"
XCB_ARGS=(
    -project "$PROJ"
    -scheme "$SCHEME"
    -configuration "$CONFIG"
    -sdk iphoneos
    -destination 'generic/platform=iOS'
    -derivedDataPath "$DD"
    CODE_SIGNING_ALLOWED=NO
    CODE_SIGNING_REQUIRED=NO
    CODE_SIGN_IDENTITY=""
    DEVELOPMENT_TEAM=""
)
if [ "$DEMO" = 1 ]; then
    # 命令行的 GCC_PREPROCESSOR_DEFINITIONS 会覆盖工程设置，这里显式给全（Release 默认没有 DEBUG）
    XCB_ARGS+=(GCC_PREPROCESSOR_DEFINITIONS="DEBUG=1")
fi
if ! xcodebuild "${XCB_ARGS[@]}" build >"$LOG" 2>&1; then
    echo "!! BUILD FAILED（完整日志 $LOG）" >&2
    grep -E "error:|BUILD FAILED" "$LOG" | head -30 >&2 || tail -40 "$LOG" >&2
    exit 1
fi
grep -E "^\*\* BUILD SUCCEEDED" "$LOG" | sed 's/^/  /'
WARN=$(grep -cE "warning:" "$LOG" || true)
echo "  日志: $LOG（warning $WARN 条）"

APP="$DD/Build/Products/$CONFIG-iphoneos/$PROJECT_NAME.app"
[ -d "$APP" ] || { echo "!! 没产出 app：$APP" >&2; exit 1; }
EXE="$APP/$PROJECT_NAME"
[ -f "$EXE" ] || { echo "!! app 里没有可执行文件：$EXE" >&2; exit 1; }

# ---------------------------------------------------------------- 构建时间戳
# 【坑】不能放在 project.yml 的 postBuildScripts 里：ProcessInfoPlistFile 是目标的最后一个
# 任务，脚本阶段跑在它之前，Set 会被随后写出的 plist 覆盖（v35 第一轮实测 ER1BuildTime 仍是 dev）。
# 旧链（build_ipa.sh）也是在打包时注入，这里保持一致：xcodebuild 之后、zip 之前写。
STAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
/usr/libexec/PlistBuddy -c "Set :ER1BuildTime $STAMP" "$APP/Info.plist" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :ER1BuildTime string $STAMP" "$APP/Info.plist" 2>/dev/null \
    || echo "  ⚠ 写不进 ER1BuildTime（$APP/Info.plist）"
echo "== ER1BuildTime = $STAMP =="

# ---------------------------------------------------------------- 打包
echo
echo "== 打包 IPA =="
if [ -z "$OUT" ]; then
    SUFFIX=""
    if [ "$DEMO" = 1 ]; then SUFFIX="-demo"; fi
    n=1
    while :; do
        cand="$OUTD/$PROJECT_NAME-xcode-$n$SUFFIX.ipa"
        [ -e "$cand" ] || break
        n=$((n + 1))
    done
    OUT="$cand"
else
    mkdir -p "$(dirname "$OUT")"
fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/er1-xcode-ipa.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/Payload"
cp -R "$APP" "$WORK/Payload/"
rm -f "$OUT"
( cd "$WORK" && zip -qry "$OUT" Payload )
echo "  $(ls -lh "$OUT" | awk '{print $9 "  (" $5 ")"}')"

# ---------------------------------------------------------------- 自检
echo
echo "== 自检（解包 IPA）=="
rm -rf "$WORK/unpacked"
mkdir -p "$WORK/unpacked"
unzip -q "$OUT" -d "$WORK/unpacked"
U_APP="$WORK/unpacked/Payload/$PROJECT_NAME.app"
FAILS=0
bad() { echo "  ✗ $*" >&2; FAILS=$((FAILS + 1)); }
ok()  { echo "  ✓ $*"; }

[ -d "$U_APP" ] || { echo "!! IPA 里没有 Payload/$PROJECT_NAME.app" >&2; exit 1; }

# 1) 结构
TOP_DIRS=$(cd "$WORK/unpacked" && ls -1)
[ "$TOP_DIRS" = "Payload" ] && ok "IPA 顶层只有 Payload/" || bad "IPA 顶层多了东西：$TOP_DIRS"

# 2) MinimumOSVersion == 16.0
PLIST="$U_APP/Info.plist"
MINOS=$(/usr/libexec/PlistBuddy -c 'Print :MinimumOSVersion' "$PLIST" 2>/dev/null || echo "(缺)")
[ "$MINOS" = "16.0" ] && ok "MinimumOSVersion = $MINOS" || bad "MinimumOSVersion = $MINOS（要求 16.0）"
DTPLAT=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleSupportedPlatforms:0' "$PLIST" 2>/dev/null || echo "(缺)")
[ "$DTPLAT" = "iPhoneOS" ] && ok "CFBundleSupportedPlatforms[0] = $DTPLAT" || bad "CFBundleSupportedPlatforms[0] = $DTPLAT"
BID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST" 2>/dev/null || echo "(缺)")
[ "$BID" = "$BUNDLE_ID" ] && ok "CFBundleIdentifier = $BID" || bad "CFBundleIdentifier = $BID（要求 $BUNDLE_ID）"
BT=$(/usr/libexec/PlistBuddy -c 'Print :ER1BuildTime' "$PLIST" 2>/dev/null || echo "(缺)")
[ "$BT" != "dev" ] && [ "$BT" != "(缺)" ] && ok "ER1BuildTime = $BT" || bad "ER1BuildTime = $BT（postBuildScript 没跑到？）"
ICON=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFiles:0' "$PLIST" 2>/dev/null || echo "(缺)")
[ "$ICON" = "AppIcon60x60" ] && ok "CFBundleIconFiles[0] = $ICON" || bad "CFBundleIconFiles[0] = $ICON"
[ -f "$U_APP/AppIcon60x60@2x.png" ] && ok "AppIcon60x60@2x.png 在 .app 根目录" || bad "缺 AppIcon60x60@2x.png"
if /usr/libexec/PlistBuddy -c 'Print :CFBundleIconName' "$PLIST" >/dev/null 2>&1; then
    bad "Info.plist 出现 CFBundleIconName（没有 Assets.car → 白图标）"
else
    ok "没有 CFBundleIconName/CFBundleIcons（finish 用根目录 png）"
fi
[ -f "$U_APP/embedded.mobileprovision" ] && bad "未签名产物里不该有 embedded.mobileprovision" || ok "无 embedded.mobileprovision（未签名，等 resign.sh）"

# 2b) .app 内白名单：只允许可执行文件 / Info.plist / PkgInfo / 两个图标
#     XcodeGen 会把源目录里的非源码文件（*.sh 等）当资源拷进 bundle，
#     这里兜底确认没有把 .sh/.h/.m/.entitlements 之类的构建文件打进包。
UNEXPECTED=""
for entry in "$U_APP"/*; do
    case "$(basename "$entry")" in
        "$PROJECT_NAME"|Info.plist|PkgInfo|AppIcon60x60@2x.png|AppIcon60x60@3x.png) ;;
        *) UNEXPECTED="$UNEXPECTED $(basename "$entry")" ;;
    esac
done
if [ -z "$UNEXPECTED" ]; then
    ok ".app 内容符合白名单（可执行文件 / Info.plist / PkgInfo / 2 个图标）"
else
    bad ".app 里有不该打进包的文件：$UNEXPECTED"
fi

# 3) 可执行文件：arch + 平台
U_EXE="$U_APP/$PROJECT_NAME"
ARCHS=$(lipo -archs "$U_EXE" 2>/dev/null || echo "?")
[ "$ARCHS" = "arm64" ] && ok "可执行文件架构 = $ARCHS" || bad "可执行文件架构 = $ARCHS（要求 arm64）"
FILE_OUT=$(file "$U_EXE" | sed 's/^[^:]*: //')
echo "    file: $FILE_OUT"
LCBV=$(otool -l "$U_EXE" | awk '/cmd LC_BUILD_VERSION/{f=1} f&&/platform/{p=$2} f&&/minos/{m=$2} f&&/sdk/{print p" "m" "$2; exit}')
set -- $LCBV
PLAT_NUM="${1:-?}"; MINOS_LC="${2:-?}"
[ "$PLAT_NUM" = "2" ] && ok "LC_BUILD_VERSION platform = 2 (PLATFORM_IOS)" \
                       || bad "LC_BUILD_VERSION platform = $PLAT_NUM（要求 2=IOS）"
[ "$MINOS_LC" = "16.0" ] && ok "LC_BUILD_VERSION minos = $MINOS_LC" || bad "LC_BUILD_VERSION minos = $MINOS_LC（要求 16.0）"

# 4) 系统框架（权威清单 = build_local.sh 的 -f 列表）
# 【坑】不要写 `nm ... | grep -q ...`：脚本开了 pipefail，`grep -q` 命中后立刻退出会给
# nm/otool 送 SIGPIPE（退出码 141），管道整体算失败 —— 自检会把"有符号"误判成"没符号"。
# 先把输出落盘，再对文件 grep。
SYMS="$WORK/syms.txt"
OTOOL_L="$WORK/otool-L.txt"
nm -a "$U_EXE" >"$SYMS" 2>/dev/null || nm "$U_EXE" >"$SYMS" 2>/dev/null || : >"$SYMS"
otool -L "$U_EXE" >"$OTOOL_L" 2>/dev/null || : >"$OTOOL_L"

echo "  --- otool -L（系统框架片段）---"
sed -n '2,80p' "$OTOOL_L" | grep -E "SwiftUI|CoreBluetooth|HealthKit|Security|UserNotifications|Network|QuartzCore|UIKit|Foundation|CoreGraphics" | sed 's/^/    /'
for fw in SwiftUI CoreBluetooth HealthKit Security UserNotifications Network QuartzCore UIKit Foundation CoreGraphics; do
    if grep -q "/$fw.framework/$fw" "$OTOOL_L"; then
        ok "链接了 $fw.framework"
    else
        bad "没链接 $fw.framework"
    fi
done

# 5) 关键符号：确认 SwiftUI 层 + Rust 核真的链进来了（不是"编过但空壳"）
#    nm 里 C 符号带前导下划线：_ER1MakeSwiftUIRootViewController（@_cdecl 导出）
if grep -qE " _ER1MakeSwiftUIRootViewController$" "$SYMS"; then
    ok "符号 _ER1MakeSwiftUIRootViewController 在二进制里（SwiftUI 根视图已链接）"
else
    bad "符号 _ER1MakeSwiftUIRootViewController 缺失（SwiftUI 根视图没进包）"
fi
for rsym in _ecg_ingest_dat _ecg_stream_push; do
    if grep -qE " ${rsym}$" "$SYMS"; then
        ok "Rust 符号 $rsym 在二进制里"
    else
        bad "Rust 符号 $rsym 缺失（libecg_*_ffi.a 没链进来）"
    fi
done

# 6) 不该进包的文件（v33/v34 用 -x 排除的 UIKit 旧页 / 开发期桩）
if grep -q 'OBJC_CLASS_\$_RecordSyncViewController' "$SYMS"; then
    bad "RecordSyncViewController 进了包（应在 project.yml excludes 里）"
else
    ok "RecordSyncViewController 未进包"
fi
if grep -q 'OBJC_CLASS_\$_BridgeViewController' "$SYMS"; then
    bad "BridgeViewController 进了包（v34 起是 SwiftUI 主页）"
else
    ok "BridgeViewController 未进包"
fi
if grep -q 'OBJC_CLASS_\$_SettingsViewController' "$SYMS"; then
    bad "SettingsViewController 进了包（v34 起是 SwiftUI 设置页）"
else
    ok "SettingsViewController 未进包"
fi

echo
if [ "$FAILS" -gt 0 ]; then
    echo "❌ 自检失败 $FAILS 项" >&2
    exit 1
fi
echo "✅ 自检全部通过"
echo
echo "== 产物 =="
echo "  IPA : $OUT"
echo "  app : $U_APP"
echo "  大小: $(du -sh "$APP" | awk '{print $1}')  (未压缩)"
echo "  dSYM: $DD/Build/Products/$CONFIG-iphoneos/$PROJECT_NAME.app.dSYM"
echo
echo "== 下一步（重签 + 装机由维护者做）=="
echo "  bash ~/taobao-cert/resign.sh \"$OUT\" \"${OUT%.ipa}-signed.ipa\""
echo "  xcrun devicectl device install app --device <UDID> <解包后的 $PROJECT_NAME.app>"
