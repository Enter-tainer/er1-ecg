#!/bin/bash
# =============================================================================
# build_ipa.sh — 在「只有 CommandLineTools、没有 Xcode、没有 iPhoneOS SDK」的 macOS 上
#                把 Objective-C 源码编译链接成 arm64 Mach-O，打包成 .ipa（未签名）。
#
# 背景【已核实 2026-10-27，macOS 26.6.2 / Apple clang 21.0.0 / CLT only】
#   - xcode-select -p = /Library/Developer/CommandLineTools，系统里没有 iPhoneOS*.sdk
#   - CLT 的 clang 认识 -target arm64-apple-ios14.0，只要 -isysroot 指到 theos/sdks
#     拉下来的 iPhoneOS16.5.sdk（含 usr/include + Framework .tbd）就能完整编译链接
#     ObjC（ARC / UIKit / Foundation / CoreBluetooth 全部 OK）
#   - 产物 otool -l 有 LC_BUILD_VERSION，platform 2 = PLATFORM_IOS，minos 14.0
#
# 用法：./build_ipa.sh -s <源码目录> -p <Info.plist> -n <可执行名> -o <输出.ipa> [选项]
#   完整选项见 -h（本脚本头部注释即帮助正文）
#
# 退出码：0 = 成功且全部校验 PASS；非 0 = 失败（原因打在 stderr）
# 依赖：clang zip unzip plutil lipo otool file shasum（全部随 CommandLineTools 自带）
# =============================================================================
set -euo pipefail

PROG=$(basename "$0")
QUIET=0
log()  { printf '[build_ipa] %s\n' "$*"; }
# 注意：所有「警告」都打到 stdout。原因：Windows 侧用 PowerShell 驱动本脚本时，
# stderr 会被 PowerShell 包成 NativeCommandError，导致外层调用方看到非零退出码
# （哪怕构建其实成功）。真错误才用 die() 走 stderr + 非零退出码。
warn() { [ "$QUIET" = 1 ] && return 0; printf '[build_ipa] ⚠ %s\n' "$*"; }
die()  { printf '[build_ipa] ✗ 错误：%s\n' "$*" >&2; exit 1; }

trap 'ec=$?; if [ "$ec" -ne 0 ]; then printf "[build_ipa] ✗ 失败（退出码 %s），见上面的错误输出\n" "$ec" >&2; fi' EXIT

usage() {
  cat <<'USAGE'
用法：build_ipa.sh -s <源码目录> -p <Info.plist> -n <可执行名> -o <输出.ipa> [选项]

必选：
  -s, --src DIR         源码目录（递归收集 *.m *.mm *.c *.s *.S）
  -p, --plist FILE      Info.plist 模板
  -n, --name NAME       可执行名 = .app 目录名 = CFBundleExecutable
  -o, --out FILE        输出 .ipa 路径

常用可选：
  -S, --sdk DIR         iPhoneOS SDK 根（默认 $LEPU_IOS_SDK 或 ~/lepu-ios/sdk/theos-sdks/iPhoneOS16.5.sdk）
  -t, --target TRIPLE   clang target（默认 arm64-apple-ios14.0；部署版本由它决定）
  -f, --framework NAME  追加链接框架（可重复；Foundation/UIKit/CoreGraphics 已默认包含）
  -l, --lname NAME      追加链接系统库 -lNAME（可重复）
  -L, --libdir DIR      追加库搜索路径（可重复）
  -I, --include DIR     追加头文件搜索路径（可重复）
  -x, --exclude GLOB    额外排除源文件（通配，可重复；默认已排除 tests/tools/*core_stub* 下的文件）
      --no-default-excludes  不排除默认规则（避免桌面 CLI/单测的 main() 冲突）
  -r, --resource PATH   打进 .app 根目录的资源（文件或目录，可重复）
      --assets DIR      AppIcon 所在目录（默认 <脚本目录>/../assets，即 ios/assets）
      --no-icon         不拷图标、不注入 CFBundleIconFiles
  -b, --bundle-id ID    CFBundleIdentifier（强制写入）
  -v, --version VER     CFBundleShortVersionString（缺省时才写）
  -V, --build-ver N     CFBundleVersion（缺省时才写）
  -c, --cflag FLAG      追加一条编译/链接选项（可重复，一条一个参数）
  -A, --adhoc           ad-hoc 签名（codesign -s -）后再打包【默认关闭】
      --no-arc          关闭 -fobjc-arc（默认开启 ARC）
      --no-build-time   不注入 ER1BuildTime
  -q, --quiet           不打印警告（CI / 被别的脚本调用时用）
      --keep            保留中间目录（排错用）
  -h, --help            本帮助

产物 Info.plist 会被强制校正/补齐这些键（见 README「为什么需要这些键」）：
  CFBundleExecutable, MinimumOSVersion, CFBundleSupportedPlatforms, DTPlatformName,
  DTSDKName, DTPlatformVersion, DTPlatformBuild, LSRequiresIPhoneOS, UILaunchScreen,
  UIRequiredDeviceCapabilities, ER1BuildTime, CFBundleIconFiles（有图标时）
USAGE
}

# ---------------------------------------------------------------------------
# 默认值
# ---------------------------------------------------------------------------
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
# SDK 选择优先级（2026-10 起官方 Xcode 已装在这台 Mac 上）：
#   1) 显式 $LEPU_IOS_SDK 或 -S/--sdk
#   2) Xcode 官方 SDK（xcrun --sdk iphoneos）—— 首选，跟着 Xcode 升级自动更新
#   3) theos 裁剪 SDK —— 只在没有 Xcode 的机器上兜底（历史遗留，可删）
SDK_XCODE=$(xcrun --sdk iphoneos --show-sdk-path 2>/dev/null || true)
SDK_DEFAULT="${LEPU_IOS_SDK:-${SDK_XCODE:-$HOME/lepu-ios/sdk/theos-sdks/iPhoneOS16.5.sdk}}"
SDK="$SDK_DEFAULT"
ASSETS_DIR="${LEPU_IOS_ASSETS:-$SCRIPT_DIR/../assets}"
USE_ICON=1
TARGET="arm64-apple-ios14.0"
SRC=""
PLIST=""
NAME=""
OUT=""
BUNDLE_ID=""
SHORT_VER=""
BUILD_VER=""
USE_ARC=1
ADHOC=0
BUILD_TIME=1
KEEP=0
DEFAULT_EXCLUDES=1

FRAMEWORKS=()
LNAMES=()
LIBDIRS=()
INCDIRS=()
RESOURCES=()
EXTRA_CFLAGS=()
EXCLUDES=()

need_arg() { [ $# -ge 2 ] || die "选项 $1 需要一个参数"; }
# 从 Windows 侧（PowerShell / 管道 / CRLF 文本）传参时，行尾可能带一个游离的 CR，
# 会让路径变成 "assets\r" 这种鬼东西。所有路径类参数统一清一次。
# 【坑】macOS 的 BSD tr 不认 '\r'（会当成「删掉反斜杠和字母 r」，把 Users 变成 Uses），
#       必须用八进制 '\015'。
clean() { printf '%s' "$1" | tr -d '\015'; }

while [ $# -gt 0 ]; do
  case "$1" in
    -s|--src)        need_arg "$@"; SRC=$(clean "$2"); shift 2 ;;
    -p|--plist)      need_arg "$@"; PLIST=$(clean "$2"); shift 2 ;;
    -n|--name)       need_arg "$@"; NAME=$(clean "$2"); shift 2 ;;
    -o|--out)        need_arg "$@"; OUT=$(clean "$2"); shift 2 ;;
    -S|--sdk)        need_arg "$@"; SDK=$(clean "$2"); shift 2 ;;
    -t|--target)     need_arg "$@"; TARGET=$(clean "$2"); shift 2 ;;
    -f|--framework)  need_arg "$@"; FRAMEWORKS+=("$(clean "$2")"); shift 2 ;;
    -l|--lname)      need_arg "$@"; LNAMES+=("$(clean "$2")"); shift 2 ;;
    -L|--libdir)     need_arg "$@"; LIBDIRS+=("$(clean "$2")"); shift 2 ;;
    -I|--include)    need_arg "$@"; INCDIRS+=("$(clean "$2")"); shift 2 ;;
    -x|--exclude)    need_arg "$@"; EXCLUDES+=("$(clean "$2")"); shift 2 ;;
    -r|--resource)   need_arg "$@"; RESOURCES+=("$(clean "$2")"); shift 2 ;;
    --assets)        need_arg "$@"; ASSETS_DIR=$(clean "$2"); shift 2 ;;
    --no-icon)       USE_ICON=0; shift ;;
    -b|--bundle-id)  need_arg "$@"; BUNDLE_ID=$(clean "$2"); shift 2 ;;
    -v|--version)    need_arg "$@"; SHORT_VER=$(clean "$2"); shift 2 ;;
    -V|--build-ver)  need_arg "$@"; BUILD_VER=$(clean "$2"); shift 2 ;;
    -c|--cflag)      need_arg "$@"; EXTRA_CFLAGS+=("$(clean "$2")"); shift 2 ;;
    -A|--adhoc)      ADHOC=1; shift ;;
    -q|--quiet)      QUIET=1; shift ;;
    --no-arc)        USE_ARC=0; shift ;;
    --no-build-time) BUILD_TIME=0; shift ;;
    --no-default-excludes) DEFAULT_EXCLUDES=0; shift ;;
    --keep)          KEEP=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    --)              shift; break ;;
    *)               die "未知参数：$1（用 -h 看用法）" ;;
  esac
done

# ---------------------------------------------------------------------------
# 参数校验
# ---------------------------------------------------------------------------
[ -n "$SRC" ]   || die "缺少 -s/--src（源码目录）"
[ -n "$PLIST" ] || die "缺少 -p/--plist（Info.plist 模板）"
[ -n "$NAME" ]  || die "缺少 -n/--name（可执行名）"
[ -n "$OUT" ]   || die "缺少 -o/--out（输出 .ipa 路径）"
[ -d "$SRC" ]   || die "源码目录不存在：$SRC"
[ -f "$PLIST" ] || die "Info.plist 不存在：$PLIST"
[ -d "$SDK" ]   || die "SDK 目录不存在：$SDK
  先跑 ios/toolchain/fetch_sdk.sh 拉 SDK（或用 -S 指定）"
case "$NAME" in */*|*' '*) die "可执行名不能含 / 或空格：$NAME" ;; esac
for t in clang zip unzip plutil lipo otool file shasum; do
  command -v "$t" >/dev/null 2>&1 || die "缺少命令：$t（应随 CommandLineTools 自带）"
done

# 部署版本只从 target 来（MinimumOSVersion 必须跟它一致）
DEPLOY_VER=$(printf '%s' "$TARGET" | sed -n 's/.*-apple-ios\([0-9][0-9.]*\).*/\1/p')
[ -n "$DEPLOY_VER" ] || die "无法从 target 解析 iOS 部署版本：$TARGET（应形如 arm64-apple-ios14.0）"

# SDK 版本用于 DTSDKName / DTPlatformVersion：优先目录名（iPhoneOS16.5.sdk → 16.5），
# 目录名不合模式时退回 SDKSettings.plist 的 CanonicalName。
SDK_BASE=$(basename "$SDK")
SDK_VER=$(printf '%s' "$SDK_BASE" | sed -n 's/^iPhoneOS\([0-9][0-9.]*\)\.sdk$/\1/p')
SDK_CANON=""
[ -f "$SDK/SDKSettings.plist" ] || die "$SDK 里没有 SDKSettings.plist，不像 iOS SDK"
SDK_CANON=$(plutil -extract CanonicalName raw "$SDK/SDKSettings.plist" 2>/dev/null || true)
if [ -z "$SDK_VER" ]; then
  SDK_VER=$(printf '%s' "$SDK_CANON" | sed -n 's/^iphoneos\([0-9][0-9.]*\)$/\1/p')
  [ -n "$SDK_VER" ] || die "无法确定 SDK 版本（目录名 $SDK_BASE / CanonicalName '$SDK_CANON'）"
fi
DTSDK_NAME="iphoneos$SDK_VER"
if [ -n "$SDK_CANON" ] && [ "iphoneos$SDK_VER" != "$SDK_CANON" ]; then
  warn "SDK 目录名说 $SDK_VER，但 SDKSettings CanonicalName=$SDK_CANON（theos 的 SDK 就是这种裁剪产物）"
  warn "  → DTSDKName 按目录名写 $DTSDK_NAME（与 SPEC 一致），LC_BUILD_VERSION 的 sdk 字段会是 $SDK_CANON 的数字"
fi

log "SDK      = $SDK（$DTSDK_NAME）"
log "target   = $TARGET（部署版本 $DEPLOY_VER）"
log "src      = $SRC"
log "name     = $NAME"
log "out      = $OUT"
log "框架     = UIKit Foundation CoreGraphics ${FRAMEWORKS[*]+${FRAMEWORKS[*]}}"
log "ARC      = $([ "$USE_ARC" = 1 ] && echo on || echo off)   adhoc 签名 = $([ "$ADHOC" = 1 ] && echo on || echo off)"
log "assets   = $ASSETS_DIR（图标 $([ "$USE_ICON" = 1 ] && echo on || echo off)）"

# SDK 结构自检（缺 .tbd 时 clang 的报错很难读，先给人话）
for fw in Foundation UIKit; do
  [ -e "$SDK/System/Library/Frameworks/$fw.framework/$fw.tbd" ] \
    || die "SDK 缺 $fw.framework/$fw.tbd —— SDK 不完整，换版本或重新拉取"
done

# ---------------------------------------------------------------------------
# 收集源文件
# ---------------------------------------------------------------------------
# 默认排除 tests/ 与 tools/ 子目录：ios/core 里的桌面 CLI / 单测都有自己的 main()，
# 一起链进 App 会 duplicate symbol _main。需要时可 --no-default-excludes 关掉。
# （真正的过滤在下面按相对路径做，这一块 EXCLUDE_ARGS 仅保留给将来的 find -prune 优化）
EXCLUDE_ARGS=()
if [ "$DEFAULT_EXCLUDES" = 1 ]; then
  EXCLUDE_ARGS+=(-path '*/tests' -o -path '*/tests/*' -o -path '*/tools' -o -path '*/tools/*' -prune -o)
fi
for x in ${EXCLUDES[*]+"${EXCLUDES[@]}"}; do
  EXCLUDE_ARGS+=(-path "$x" -prune -o)
done

SRC_FILES=()
EXCLUDED=()
while IFS= read -r f; do
  [ -n "$f" ] && SRC_FILES+=("$f")
done <<EOF
$(find "$SRC" -type f \( -name '*.m' -o -name '*.mm' -o -name '*.c' -o -name '*.s' -o -name '*.S' \) -print 2>/dev/null | LC_ALL=C sort)
EOF
NSRC=${#SRC_FILES[@]}
[ "$NSRC" -gt 0 ] || die "在 $SRC 下没找到任何 .m/.mm/.c/.s 源文件"

# 真正做排除（上面用 find 收集，这里过滤，逻辑简单不易错）
if [ "$DEFAULT_EXCLUDES" = 1 ] || [ ${#EXCLUDES[@]} -gt 0 ]; then
  KEPT=()
  for f in ${SRC_FILES[*]+"${SRC_FILES[@]}"}; do
    rel=${f#"$SRC"/}
    drop=0
    if [ "$DEFAULT_EXCLUDES" = 1 ]; then
      # *core_stub* 覆盖 core_stub/ 和 app 里的 _dev_core_stub/（后者自带一个 main()）
      case "$rel" in
        tests/*|*/tests/*|test/*|*/test/*|tools/*|*/tools/*|*core_stub*/*) drop=1 ;;
      esac
    fi
    for x in ${EXCLUDES[*]+"${EXCLUDES[@]}"}; do
      case "$rel" in $x) drop=1 ;; esac
    done
    if [ "$drop" = 1 ]; then EXCLUDED+=("$rel"); else KEPT+=("$f"); fi
  done
  SRC_FILES=(${KEPT[*]+"${KEPT[@]}"})
  NSRC=${#SRC_FILES[@]}
  [ ${#EXCLUDED[@]} -gt 0 ] && log "已排除（非 App 源码）：${EXCLUDED[*]}"
  [ "$NSRC" -gt 0 ] || die "排除后没有源文件可编（检查 -x / --no-default-excludes）"
fi
log "源文件 $NSRC 个"

# ---------------------------------------------------------------------------
# 工作目录 / 骨架
# ---------------------------------------------------------------------------
WORK=$(mktemp -d "${TMPDIR:-/tmp}/build_ipa.XXXXXX")
cleanup() {
  if [ "$KEEP" = 1 ]; then printf '[build_ipa] 中间目录保留：%s\n' "$WORK"
  else rm -rf "$WORK"; fi
}
trap cleanup EXIT

STAGE="$WORK/stage"
APP_DIR="$STAGE/Payload/$NAME.app"
BIN="$APP_DIR/$NAME"
mkdir -p "$APP_DIR"

# ---------------------------------------------------------------------------
# 编译 + 链接
# ---------------------------------------------------------------------------
CLANG_ARGS=(
  -target "$TARGET"
  -isysroot "$SDK"
  -O2 -g0
  -Wall -Wno-unused-parameter
  -fno-common -fobjc-exceptions
)
[ "$USE_ARC" = 1 ] && CLANG_ARGS+=(-fobjc-arc)
[ "${ER1_BUILD_DEMO:-0}" = "1" ] && CLANG_ARGS+=(-DDEBUG=1)  # vphone 截图用 demo 数据（Release 不含）
# 注意：不单独传 -miphoneos-version-min —— 部署版本已经写在 -target 里，
# 两者同时出现容易互相打架（见 README「MinimumOSVersion 与 -target 的关系」）。

LINK_ARGS=(
  -o "$BIN"
  -framework Foundation
  -framework UIKit
  # 【已核实·重要】必须显式加 CoreGraphics：
  #   theos 裁剪版 UIKit.tbd 的 reexported-libraries 指向 PrivateFrameworks/UIKitCore，
  #   而 SDK 里没有 PrivateFrameworks，UIKit → CoreGraphics 的再导出链断了，
  #   于是 CGRectZero / kCGColorWhite 之类的「真符号」会 undefined。
  #   真实 Xcode SDK 靠 UIKitCore 再导出 CoreGraphics，这里只能手工补 -framework CoreGraphics。
  -framework CoreGraphics
)
# 注意：不要传 -Wl,-undefined,error —— 本机 ld64 会警告 "-undefined error is deprecated"，
# 而且它本来就是这个平台的默认行为（未定义符号必然报错）。
for fw in ${FRAMEWORKS[*]+"${FRAMEWORKS[@]}"}; do LINK_ARGS+=(-framework "$fw"); done
for l  in ${LNAMES[*]+"${LNAMES[@]}"};       do LINK_ARGS+=(-l"$l"); done
for d  in ${LIBDIRS[*]+"${LIBDIRS[@]}"};     do LINK_ARGS+=(-L"$d"); done
for d  in ${INCDIRS[*]+"${INCDIRS[@]}"};     do CLANG_ARGS+=(-I"$d"); done
CLANG_ARGS+=(-I"$SRC")
for c  in ${EXTRA_CFLAGS[*]+"${EXTRA_CFLAGS[@]}"}; do CLANG_ARGS+=("$c"); done

printf -v CLANG_CMD '%q ' clang "${CLANG_ARGS[@]}" "${SRC_FILES[@]}" "${LINK_ARGS[@]}"
log "clang 命令："
printf '%s\n' "  $CLANG_CMD"

set +e
clang "${CLANG_ARGS[@]}" "${SRC_FILES[@]}" "${LINK_ARGS[@]}" 2> "$WORK/clang.stderr"
CLANG_EC=$?
set -e
if [ $CLANG_EC -ne 0 ]; then
  printf '\n[build_ipa] ✗ clang 失败（退出码 %s），stderr 如下：\n' "$CLANG_EC" >&2
  sed 's/^/    /' "$WORK/clang.stderr" >&2
  printf '\n[build_ipa] 常见原因：\n' >&2
  printf '  - 头文件找不到：检查 -I 路径 / SDK usr/include 是否完整\n' >&2
  printf '  - undefined symbol _OBJC_CLASS_$_XXX：少 -framework XXX\n' >&2
  printf '  - 找不到 XXX.tbd：SDK 被裁剪过头，退化到 iPhoneOS15.6/14.5\n' >&2
  printf '  - duplicate symbol _main：把 tests/tools 里的 CLI 也编进来了，用 -x 排除\n' >&2
  exit $CLANG_EC
fi
[ -s "$WORK/clang.stderr" ] && { log "clang 告警："; sed 's/^/    /' "$WORK/clang.stderr" >&2; }
[ -f "$BIN" ] || die "clang 报成功但没产出可执行文件：$BIN"
chmod 755 "$BIN"
log "编译链接完成：$(ls -l "$BIN" | awk '{print $5}') 字节"

# ---------------------------------------------------------------------------
# Info.plist：复制 + 强制校正平台标记 + 注入构建时间
# ---------------------------------------------------------------------------
APP_PLIST="$APP_DIR/Info.plist"
cp "$PLIST" "$APP_PLIST"
plutil -lint "$APP_PLIST" >/dev/null || die "Info.plist 格式非法：$PLIST"

# 【已核实】macOS 26.6.2 的 plutil：-replace 在键不存在时会自动插入；-json 可写数组/字典。
pl_has()     { plutil -p "$APP_PLIST" | grep -F "\"$1\" =>" >/dev/null 2>&1; }
pl_get()     { plutil -extract "$1" raw "$APP_PLIST" 2>/dev/null || true; }
force_str()  { plutil -replace "$1" -string "$2" "$APP_PLIST"; }
force_bool() { plutil -replace "$1" -bool   "$2" "$APP_PLIST"; }
force_json() { plutil -replace "$1" -json   "$2" "$APP_PLIST"; }
ensure_str() { pl_has "$1" || force_str "$1" "$2"; }
ensure_json(){ pl_has "$1" || force_json "$1" "$2"; }

# --- 契约键（维护者/SPEC §4.4）：这些由构建环境决定，脚本强制写，App 侧写了也以脚本为准
force_str  CFBundleExecutable "$NAME"            # 必须等于二进制文件名，否则装上也起不来
force_str  MinimumOSVersion   "$DEPLOY_VER"      # 必须等于 LC_BUILD_VERSION 的 minos
force_json CFBundleSupportedPlatforms '["iPhoneOS"]'
force_str  DTPlatformName     "iphoneos"
force_str  DTSDKName          "$DTSDK_NAME"
force_str  DTPlatformVersion  "$SDK_VER"
force_str  DTPlatformBuild    ""                 # 留空字符串（没有 Xcode build 号）
force_bool LSRequiresIPhoneOS true
force_json UILaunchScreen     '{}'               # 缺了会被当「无 launch screen」兼容模式跑
force_json UIRequiredDeviceCapabilities '["arm64","bluetooth-le"]'

# --- 应用身份键：允许 App 的 Info.plist 自带；缺了才补
[ -n "$BUNDLE_ID" ] && force_str CFBundleIdentifier "$BUNDLE_ID"
ensure_str CFBundleIdentifier ""
[ -n "$(pl_get CFBundleIdentifier)" ] && [ -z "$(pl_get CFBundleIdentifier | grep -E '^\$\(|error' || true)" ] \
  || die "Info.plist 没有 CFBundleIdentifier，且没给 -b/--bundle-id"
[ -n "$SHORT_VER" ] && force_str CFBundleShortVersionString "$SHORT_VER"
ensure_str CFBundleShortVersionString "0.1.0"
[ -n "$BUILD_VER" ] && force_str CFBundleVersion "$BUILD_VER"
ensure_str CFBundleVersion "1"
ensure_str CFBundleName "$NAME"
ensure_str CFBundleDisplayName "$NAME"
ensure_str CFBundlePackageType "APPL"
ensure_str CFBundleInfoDictionaryVersion "6.0"
ensure_str CFBundleDevelopmentRegion "en"
ensure_json UIDeviceFamily '[1]'

# --- 构建时间（维护者契约：App 页脚显示，用户回报问题时用来确认版本）
if [ "$BUILD_TIME" = 1 ]; then
  BT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  force_str ER1BuildTime "$BT"
  log "ER1BuildTime = $BT"
fi

# 蓝牙权限文案缺失 → iOS 13+ 首次用 CBCentralManager 直接崩，构建时先吼出来
if [ -z "$(pl_get NSBluetoothAlwaysUsageDescription)" ]; then
  warn "Info.plist 缺 NSBluetoothAlwaysUsageDescription —— 真机上一用蓝牙就崩（ios-app 需补）"
fi
plutil -lint "$APP_PLIST" >/dev/null || die "注入后 Info.plist 非法（内部错误）"

# 资源 / PkgInfo / 清扩展属性
for r in ${RESOURCES[*]+"${RESOURCES[@]}"}; do
  [ -e "$r" ] || die "资源不存在：$r"
  cp -R "$r" "$APP_DIR/"
  log "资源：$(basename "$r")"
done
# ---------------------------------------------------------------
# App 图标：直接放 png 到 .app 根目录 + CFBundleIconFiles
#   为什么不用 Assets.car：那需要 actool，CLT 里没有，也搞不了 asset catalog。
#   所以也绝不能写 CFBundleIconName / CFBundleIcons —— 系统会去 Assets.car 找，
#   找不到就是白图标。iOS 14 仍认 CFBundleIconFiles（值是不带扩展名的基名）。
# ---------------------------------------------------------------
if [ "$USE_ICON" = 1 ]; then
  ICON_OK=0
  for icon in AppIcon60x60@2x.png AppIcon60x60@3x.png; do
    if [ -f "$ASSETS_DIR/$icon" ]; then
      cp "$ASSETS_DIR/$icon" "$APP_DIR/$icon"
      ICON_OK=1
      log "图标：$icon（$(ls -l "$APP_DIR/$icon" | awk '{print $5}') 字节）"
    else
      warn "缺图标文件：$ASSETS_DIR/$icon（桌面图标可能发白）"
    fi
  done
  if [ "$ICON_OK" = 1 ]; then
    force_json CFBundleIconFiles '["AppIcon60x60"]'
  else
    warn "一个图标都没拷到，桌面会是白图标"
  fi
fi

printf 'APPL????' > "$APP_DIR/PkgInfo"
xattr -cr "$STAGE" >/dev/null 2>&1 || true

# 可选 ad-hoc 签名（不联网、不用证书；SideStore 装的时候整包重签）
if [ "$ADHOC" = 1 ]; then
  log "ad-hoc 签名（codesign -s -）..."
  if codesign --force --sign - --timestamp=none "$APP_DIR" 2> "$WORK/codesign.stderr"; then
    log "ad-hoc 完成：$(codesign -dv "$APP_DIR" 2>&1 | tr '\n' ' ' | cut -c1-110)"
  else
    die "ad-hoc 签名失败：$(cat "$WORK/codesign.stderr")"
  fi
fi

# ---------------------------------------------------------------------------
# 打包：必须 cd 到 stage 再 zip（否则路径前缀/../ 进包）；-X 是 __MACOSX/._* 的开关
# ---------------------------------------------------------------------------
mkdir -p "$(dirname "$OUT")"
OUT_ABS="$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
rm -f "$OUT_ABS"
(
  cd "$STAGE"
  zip -q -r -X -y "$OUT_ABS" Payload -x '*.DS_Store' -x '__MACOSX/*' -x '*/._*' -x '*.git*'
)
[ -f "$OUT_ABS" ] || die "zip 没产出 $OUT_ABS"
log "打包完成：$OUT_ABS（$(ls -l "$OUT_ABS" | awk '{print $5}') 字节）"

# ===========================================================================
# 校验
# ===========================================================================
FAILS=0
ok()  { printf '  ✓ %s\n' "$*"; }
bad() { printf '  ✗ %s\n' "$*"; FAILS=$((FAILS+1)); }
log "==== 校验 ===="
zip_list=$(unzip -l "$OUT_ABS" 2>&1 || true)

# 1) Mach-O
file_out=$(file "$BIN")
case "$file_out" in
  *"Mach-O 64-bit executable arm64"*) ok "file: $file_out" ;;
  *) bad "file 不是 arm64 Mach-O 可执行文件：$file_out" ;;
esac

# 2) lipo
lipo_out=$(lipo -info "$BIN" 2>&1 || true)
case "$lipo_out" in *arm64*) ok "lipo: $lipo_out" ;; *) bad "lipo 无 arm64：$lipo_out" ;; esac

# 3) LC_BUILD_VERSION：platform 必须是 iOS
#    【已核实】CLT 自带 otool 打印的是数字 `platform 2`（不是 `platform IOS`），
#    PLATFORM_IOS = 2。这里用 python3 直接解析 Mach-O，拿数字再翻译成名字，最可靠。
PLAT_OK=0
if command -v python3 >/dev/null 2>&1; then
  py_out=$(python3 - "$BIN" <<'PY' 2>&1 || true
import struct, sys
data = open(sys.argv[1], 'rb').read()
if len(data) < 32 or struct.unpack('<I', data[:4])[0] != 0xfeedfacf:
    sys.exit("不是 64 位 Mach-O")
ncmds = struct.unpack('<I', data[16:20])[0]
names = {1: 'macOS', 2: 'IOS', 3: 'tvOS', 4: 'watchOS', 5: 'bridgeOS', 6: 'macCatalyst',
         7: 'IOSSimulator', 8: 'tvOSSimulator', 9: 'watchOSSimulator', 10: 'DriverKit'}
off = 32
def ver(n):
    return "%d.%d.%d" % (n >> 16, (n >> 8) & 0xff, n & 0xff)
for _ in range(ncmds):
    cmd, size = struct.unpack('<II', data[off:off+8])
    if cmd == 0x32:  # LC_BUILD_VERSION
        plat, minos, sdk, _n = struct.unpack('<IIII', data[off+8:off+24])
        print("platform=%d(%s) minos=%s sdk=%s" % (plat, names.get(plat, '?'), ver(minos), ver(sdk)))
        sys.exit(0)
    if cmd == 0x25:  # LC_VERSION_MIN_IPHONEOS
        minos, sdk = struct.unpack('<II', data[off+8:off+16])
        print("platform=2(IOS,LC_VERSION_MIN_IPHONEOS) minos=%s sdk=%s" % (ver(minos), ver(sdk)))
        sys.exit(0)
    off += size
sys.exit("没有 LC_BUILD_VERSION / LC_VERSION_MIN_IPHONEOS")
PY
)
  case "$py_out" in
    *"platform=2(IOS"*) ok "LC_BUILD_VERSION: $py_out" ; PLAT_OK=1 ;;
    *) bad "LC_BUILD_VERSION 不是 iOS：$py_out" ;;
  esac
else
  warn "没有 python3，退化用 otool 判断"
  otool_out=$(otool -l "$BIN" | grep -A6 LC_BUILD_VERSION || true)
  case "$otool_out" in
    *"platform IOS"*) ok "LC_BUILD_VERSION: platform IOS" ; PLAT_OK=1 ;;
    *"platform 2"*)   ok "LC_BUILD_VERSION: platform 2 (=IOS)" ; PLAT_OK=1 ;;
    *) bad "otool 没看到 iOS 的 LC_BUILD_VERSION" ;;
  esac
fi

# 4) minos 与 MinimumOSVersion 一致
if [ "$PLAT_OK" = 1 ]; then
  case "$py_out" in
    *"minos=$DEPLOY_VER"*) ok "minos=$DEPLOY_VER 与 MinimumOSVersion 一致" ;;
    *"minos="*) bad "minos 与部署版本 $DEPLOY_VER 不一致：$py_out" ;;
  esac
fi

# 5) 框架真的链进来了
#    Foundation/UIKit 与 -f 传入的框架必须出现；CoreGraphics 是自动补的，
#    App 若完全没用 CG 符号，ld 可能不保留这条 load command，故只告警不判失败。
otool_L=$(otool -L "$BIN" 2>&1 || true)
for fw in Foundation UIKit ${FRAMEWORKS[*]+"${FRAMEWORKS[@]}"}; do
  case "$otool_L" in
    *"/$fw.framework/$fw"*) ok "链接了 $fw.framework" ;;
    *) bad "otool -L 里没有 $fw.framework（框架没真链上）" ;;
  esac
done
case "$otool_L" in
  *"/CoreGraphics.framework/CoreGraphics"*) ok "链接了 CoreGraphics.framework（补 UIKit 断掉的再导出）" ;;
  *) warn "otool -L 里没有 CoreGraphics（App 未用到 CG 真符号时正常）" ;;
esac

# 6) Info.plist 契约键
check_pl() {  # key expected
  local v; v=$(plutil -extract "$1" raw "$APP_PLIST" 2>&1 || true)
  if [ "$v" = "$2" ]; then ok "$1 = $v"; else bad "$1 = '$v'，应为 '$2'"; fi
}
check_pl CFBundleExecutable "$NAME"
check_pl MinimumOSVersion "$DEPLOY_VER"
check_pl DTSDKName "$DTSDK_NAME"
check_pl DTPlatformName "iphoneos"
check_pl DTPlatformVersion "$SDK_VER"
for k in CFBundleIdentifier CFBundleDisplayName CFBundleName CFBundleShortVersionString CFBundleVersion; do
  v=$(plutil -extract "$k" raw "$APP_PLIST" 2>&1 || true)
  case "$v" in ""|*"does not exist"*|*error*) bad "Info.plist 缺 $k" ;; *) ok "$k = $v" ;; esac
done
for k in CFBundleSupportedPlatforms UIRequiredDeviceCapabilities UILaunchScreen; do
  if pl_has "$k"; then ok "$k 存在"; else bad "Info.plist 缺 $k"; fi
done
if [ "$BUILD_TIME" = 1 ]; then
  v=$(pl_get ER1BuildTime); [ -n "$v" ] && ok "ER1BuildTime = $v" || bad "ER1BuildTime 没注入"
fi
if [ "$USE_ICON" = 1 ] && pl_has CFBundleIconFiles; then
  ok "CFBundleIconFiles 已注入"
  case "$zip_list" in
    *"Payload/$NAME.app/AppIcon60x60@2x.png"*) ok "ipa 内含 AppIcon60x60@2x.png" ;;
    *) bad "ipa 内缺 AppIcon60x60@2x.png" ;;
  esac
fi
# 这两个键只有在有 Assets.car 时才该出现，我们没有 → 出现就是白图标的元凶
if pl_has CFBundleIconName || pl_has CFBundleIcons; then
  bad "Info.plist 出现 CFBundleIconName/CFBundleIcons（需要 Assets.car，会导致白图标）"
fi

# 7) ipa 结构与垃圾文件
case "$zip_list" in *"Payload/$NAME.app/$NAME"*) ok "结构：Payload/$NAME.app/$NAME" ;;
  *) bad "ipa 里没有 Payload/$NAME.app/$NAME" ;; esac
case "$zip_list" in *"Payload/$NAME.app/Info.plist"*) ok "结构：Payload/$NAME.app/Info.plist" ;;
  *) bad "ipa 里没有 Payload/$NAME.app/Info.plist" ;; esac
junk=$(printf '%s\n' "$zip_list" | grep -E '__MACOSX|\.DS_Store|/\._' || true)
[ -z "$junk" ] && ok "无 __MACOSX / .DS_Store / ._* 垃圾" || bad "ipa 有垃圾文件：$junk"
bad_top=$(printf '%s\n' "$zip_list" | awk '{print $4}' | sed '/^$/d' \
  | grep -vE '^Payload(/|$)' | grep -vE '^(Name|----.*)$|^[A-Za-z]+$' || true)
[ -z "$bad_top" ] && ok "zip 顶层只有 Payload/" || bad "zip 里有 Payload/ 之外的条目：$bad_top"

# 8) ipa 内可执行文件与构建产物字节一致（防 zip 错位/截断）
local_sha=$(shasum -a 256 "$BIN" | awk '{print $1}')
zip_sha=$(unzip -p "$OUT_ABS" "Payload/$NAME.app/$NAME" | shasum -a 256 | awk '{print $1}')
[ "$local_sha" = "$zip_sha" ] && ok "ipa 内可执行文件 sha256 与构建产物一致" \
  || bad "ipa 内可执行文件 sha256 不一致"

# 9) 签名状态（预期未签名；-A 时是 adhoc）
codesign_out=$(codesign -dv "$BIN" 2>&1 || true)
case "$codesign_out" in
  *"code object is not signed at all"*) ok "签名状态：未签名（预期，SideStore 会重签）" ;;
  *"Signature=adhoc"*)                  ok "签名状态：ad-hoc（SideStore 会重签覆盖）" ;;
  *) warn "签名状态：$codesign_out" ;;
esac

echo
if [ "$FAILS" -eq 0 ]; then
  printf '[build_ipa] ✅ 全部校验 PASS — %s\n' "$OUT_ABS"
  exit 0
else
  printf '[build_ipa] ❌ %s 项校验失败 — %s\n' "$FAILS" "$OUT_ABS" >&2
  exit 1
fi
