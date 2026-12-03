#!/bin/bash
# =============================================================================
# xcode_post.sh — Xcode 装好之后的自动化收尾（无需人工，除 sudo 那一步）
#
# 做的事：
#   1) 等 /Applications/Xcode.app 出现（可带超时）
#   2) 切 xcode-select 到 Xcode
#   3) 打印 xcodebuild / iOS SDK 版本
#   4) 检查许可证是否已接受（未接受则给出你要手敲的一行命令）
#   5) 列出可选：下载 iOS 平台运行时（模拟器），以及我们的项目能否用官方 SDK 构建
#
# 用法： bash xcode_post.sh [等待秒数，默认 900]
# =============================================================================
set +e

WAIT_S="${1:-900}"
XCODE_APP="/Applications/Xcode.app"
ELAPSED=0

echo "== 1) 等待 Xcode.app（最多 ${WAIT_S}s）=="
while [ ! -d "$XCODE_APP" ]; do
  if [ "$ELAPSED" -ge "$WAIT_S" ]; then
    echo "TIMEOUT: 还没出现 $XCODE_APP（下载可能没开始，或还在下载）"
    echo "提示：App Store 里 Xcode 页面点「获取」后，下载进度在 App Store 顶部的「下载」里。"
    exit 3
  fi
  sleep 10
  ELAPSED=$((ELAPSED + 10))
  # 尽量给出可观测的进度线索
  if [ $((ELAPSED % 60)) -eq 0 ]; then
    echo "  ...已等 ${ELAPSED}s"
    du -sh /Applications/Xcode.app 2>/dev/null
    ls -la /private/var/folders/*/*/C/com.apple.appstore/*/ 2>/dev/null | tail -3
  fi
done
echo "OK  出现 Xcode.app，体积 $(du -sh "$XCODE_APP" 2>/dev/null | cut -f1)"

echo
echo "== 2) 切换 xcode-select =="
sudo -n xcode-select -s "$XCODE_APP" 2>/dev/null
if [ $? -ne 0 ]; then
  echo "需要管理员权限，请你在 Mac 终端里手敲这一行："
  echo "    sudo xcode-select -s /Applications/Xcode.app"
else
  echo "OK  xcode-select -> $XCODE_APP"
fi
echo "  当前：$(xcode-select -p)"

echo
echo "== 3) 版本 =="
"$XCODE_APP/Contents/Developer/usr/bin/xcodebuild" -version 2>&1 | head -3
echo "  iOS SDK: $(xcrun --sdk iphoneos --show-sdk-version 2>&1)"
echo "  iOS SDK 路径: $(xcrun --sdk iphoneos --show-sdk-path 2>&1)"

echo
echo "== 4) 许可证 / 首次启动组件 =="
LIC_OUT=$("$XCODE_APP/Contents/Developer/usr/bin/xcodebuild" -checkFirstLaunchStatus 2>&1)
echo "  checkFirstLaunchStatus: $LIC_OUT"
if [ $? -ne 0 ] || echo "$LIC_OUT" | grep -qi "license"; then
  echo "  >> 需要你处理（二选一，都要管理员密码）："
  echo "     方式A：打开一次 Xcode.app，按提示点「Agree」，让它自己装组件"
  echo "     方式B：在终端执行  sudo xcodebuild -license accept && sudo xcodebuild -runFirstLaunch"
fi

echo
echo "== 5) 可选：装 iOS 模拟器运行时（约 7-10 GB，只做真机调试可跳过）=="
echo "  要装就执行： xcodebuild -downloadPlatform iOS"
echo "  当前运行时：$(xcrun simctl list runtimes 2>/dev/null | head -5)"

echo
echo "== 6) 用官方 SDK 交叉验证我们的 ipa 构建（可选，需先完成第 2/4 步）=="
echo "  cd /Users/<you>/lepu-ios-lead && LEPU_IOS_SDK=\$(xcrun --sdk iphoneos --show-sdk-path) \\"
echo "    bash ios/app/build_local.sh /Users/<you>/lepu-ios-lead/out/ER1RRBridge-xcodeSDK.ipa"
echo
echo "DONE"
