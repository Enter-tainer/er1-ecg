#!/bin/bash
# build.sh — 编译 macOS 端 hrscan（只需要 Command Line Tools 的 clang，不需要 Xcode）
#
# 用法:
#   bash build.sh            # 只编 CLI: ./hrscan
#   bash build.sh --app      # 额外打一个 .build/HRScan.app（GUI 里跑、TCC 弹窗最可靠）
#
# 关键点（踩坑记录）:
#   1. 一定要把 Info.plist 用 __TEXT,__info_plist 段嵌进可执行文件里。
#      macOS 11+ 访问蓝牙要求 NSBluetoothAlwaysUsageDescription；纯 CLI 没有 bundle 时
#      这个键不存在，CoreBluetooth 会直接失败（或进程被 TCC 杀掉）。嵌入后进程才有
#      bundle id + 用途说明，TCC 才能正常弹窗。
#   2. 编完做一次 ad-hoc codesign：给 TCC 一个较稳定的程序身份（授权按程序身份存）。
#      注意：每次重新编译 cdhash 会变，可能重新弹窗；想避免就只重新编译一次然后一直用。
#   3. 不链接 UIKit/AppKit：这是命令行工具，输出直接打到 stdout。

set -eu
cd "$(dirname "$0")"

BUILD_DIR=.build
mkdir -p "$BUILD_DIR"
CC="${CC:-clang}"

# ---------- 生成 Info.plist ----------
# CFBundleIdentifier 决定 TCC 里显示的名字/记授权用的身份，别随便改。
cat > "$BUILD_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>com.mgt.hrscan</string>
	<key>CFBundleName</key>
	<string>hrscan</string>
	<key>CFBundleDisplayName</key>
	<string>hrscan</string>
	<key>CFBundleExecutable</key>
	<string>hrscan</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>1.0.0</string>
	<key>CFBundleVersion</key>
	<string>1</string>
	<key>LSMinimumSystemVersion</key>
	<string>11.0</string>
	<key>NSBluetoothAlwaysUsageDescription</key>
	<string>hrscan 需要蓝牙来扫描并订阅心率服务 0x180D/0x2A37，验证 ER1 RR 桥是否在推带 RR 的心率包。</string>
	<key>NSBluetoothPeripheralUsageDescription</key>
	<string>同上（旧系统兼容键）。</string>
</dict>
</plist>
PLIST

# ---------- 编译 ----------
echo "[1/3] 编译 hrscan …"
$CC -O2 -fobjc-arc -Wall -Wextra \
    -o hrscan hrscan.m \
    -framework Foundation -framework CoreBluetooth \
    -Wl,-sectcreate,__TEXT,__info_plist,"$BUILD_DIR/Info.plist"

# ---------- ad-hoc 签名 ----------
echo "[2/3] ad-hoc 签名 …"
if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - --identifier com.mgt.hrscan hrscan 2>/dev/null \
        && echo "     已 ad-hoc 签名" \
        || echo "     警告: codesign 失败（不影响运行）"
else
    echo "     警告: 没有 codesign，跳过"
fi

# ---------- 可选 .app bundle ----------
if [ "${1:-}" = "--app" ]; then
    echo "[3/3] 打 .build/HRScan.app …"
    APP="$BUILD_DIR/HRScan.app"
    rm -rf "$APP"
    mkdir -p "$APP/Contents/MacOS"
    cp hrscan "$APP/Contents/MacOS/hrscan"
    cp "$BUILD_DIR/Info.plist" "$APP/Contents/Info.plist"
    codesign --force --sign - "$APP" 2>/dev/null || true
    echo "     生成 $APP"
    echo "     GUI 里跑: open \"$PWD/$APP\" --args list --seconds 10"
else
    echo "[3/3] 跳过 .app（需要时: bash build.sh --app）"
fi

echo
echo "构建完成: $PWD/hrscan"
$PWD/hrscan --version || true
echo
echo "查看嵌入的 Info.plist:  otool -s __TEXT __info_plist hrscan | xxd -r -p | head"
echo "签名状态:              codesign -dv hrscan"
