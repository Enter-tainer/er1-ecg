#!/bin/bash
# =============================================================================
# build_xcode.sh — 用 Xcode 工程（ios/ER1RRBridge.xcodeproj）构建并打包 ipa
#
# 与 build_local.sh 的区别：
#   build_local.sh = 直接调 clang（零 Xcode 的老路，保留给无 Xcode 机器 / CI）
#   build_xcode.sh = xcodebuild 走标准工程（Xcode 里 Run/断点/真机日志都用这个）
#
# 用法（在 Mac 上）：
#   bash ios/toolchain/build_xcode.sh [输出.ipa] [Debug|Release]
#   默认 out/ER1RRBridge.ipa、Release、不签名（交给 SideStore 重签）
#
# 要装到真机并调试：直接用 Xcode 打开 ios/ER1RRBridge.xcodeproj，
#   在 Signing & Capabilities 里选你的 Team，然后 Run。
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"          # <repo>/ios
PROJ="$IOS/ER1RRBridge.xcodeproj"
OUT="${1:-$IOS/out/ER1RRBridge.ipa}"
CONF="${2:-Release}"
DD="$IOS/.build/xcode-dd"

if [ ! -d "$PROJ" ]; then
  echo "!! 找不到 $PROJ" >&2
  exit 2
fi

echo "== 工程 =="
echo "  project = $PROJ"
echo "  config  = $CONF"
echo "  output  = $OUT"

echo
echo "== xcodebuild =="
xcodebuild \
  -project "$PROJ" \
  -scheme ER1RRBridge \
  -configuration "$CONF" \
  -sdk iphoneos \
  -derivedDataPath "$DD" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  ONLY_ACTIVE_ARCH=NO \
  build 2>&1 | tail -25

APP="$DD/Build/Products/$CONF-iphoneos/ER1RRBridge.app"
if [ ! -d "$APP" ]; then
  echo "!! 构建完成但找不到 $APP" >&2
  exit 3
fi
echo
echo "== 产物 .app =="
du -sh "$APP"

# 打包成 ipa（只做 packaging，不做 plist 注入——Info.plist 里已含所需键）
STAGE=$(mktemp -d)
mkdir -p "$STAGE/Payload"
cp -R "$APP" "$STAGE/Payload/"
# 输出路径必须先转绝对路径：下面会 cd 进 STAGE 再 zip，相对路径会失效
mkdir -p "$(dirname "$OUT")"
OUT="$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
rm -f "$OUT"
( cd "$STAGE" && zip -qry "$OUT" Payload )
rm -rf "$STAGE"

echo
echo "== ipa =="
ls -lh "$OUT"

echo
echo "== 关键字段 =="
TMP=$(mktemp -d)
unzip -q "$OUT" -d "$TMP"
PL="$TMP/Payload/ER1RRBridge.app/Info.plist"
for k in CFBundleIdentifier CFBundleExecutable CFBundleDisplayName \
         CFBundleShortVersionString CFBundleVersion MinimumOSVersion \
         DTSDKName DTPlatformVersion ER1BuildTime UIBackgroundModes CFBundleIconFiles; do
  printf '  %-28s = %s\n' "$k" "$(/usr/libexec/PlistBuddy -c "Print :$k" "$PL" 2>/dev/null | tr '\n' ' ')"
done
echo "  --- 图标 ---"
ls "$TMP/Payload/ER1RRBridge.app/" | grep -i appicon || echo "  (无图标！)"
echo "  --- 架构 ---"
lipo -info "$TMP/Payload/ER1RRBridge.app/ER1RRBridge" 2>&1
rm -rf "$TMP"
echo
echo "== 完成：$OUT =="
