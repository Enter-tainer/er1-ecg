#!/bin/bash
# =============================================================================
# build_local.sh —— 真机 IPA 的「旧入口」，v35 起**委派**给 XcodeGen 工程
#
# 为什么改：v33/v34 这条链是「clang 一条命令 + zip」（ios/toolchain/build_ipa.sh），
# Swift 混编靠本脚本里手工跑
#   swiftc -parse-as-library -import-objc-header ER1Bridging.h → .o → libtool → libER1Swift.a
# 再交给 build_ipa.sh 的 -l ER1Swift 链接。那套手工步骤只因为"没有 Xcode 工程"才存在；
# v35 起工程由 ios/project.yml（XcodeGen）生成，Swift / bridging header / 链接顺序 /
# Info.plist 处理全部交给 xcodebuild，**手工 swiftc 步骤已删除**。
#
# 保留本文件的目的：
#   1) 不破坏历史调用方（CI、notes 里的命令）：参数与输出位置语义保持不变；
#   2) 让"旧链为什么不能直接编 Swift"这件事有一处明确交代。
#
# 用法（Mac，仓库根；与 v34 相同）：
#   bash ios/app/build_local.sh                    # → out/tech40/ER1RRBridge-xcode-<n>.ipa
#   bash ios/app/build_local.sh /tmp/x.ipa         # → 指定输出路径
#   ER1_BUILD_DEMO=1 bash ios/app/build_local.sh   # → 等价的 --demo（DEBUG=1）
#
# 想要**纯 clang** 的打包链（不经过 Xcode 工程）：
#   ios/toolchain/build_ipa.sh 本身没有改动，仍然可用（-s/-p/-n/-o/-f/-l/-x ...），
#   只是它不知道 Swift：拿它编本 App 的 ObjC 部分可以，但 Er1MakeSwiftUIRootViewController
#   会缺符号 —— 也就是说 SwiftUI 页面之后，"clang 单命令"不再是完整链路。
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"     # = <repo>/ios/app
IOS="$(cd "$HERE/.." && pwd)"             # = <repo>/ios
OUT_ARG="${1:-}"

ARGS=()
if [ -n "$OUT_ARG" ]; then
    ARGS+=(--out "$OUT_ARG")
fi
if [ "${ER1_BUILD_DEMO:-0}" = "1" ]; then
    echo "[build_local] ER1_BUILD_DEMO=1 → --demo（DEBUG=1，含 UIDemoState / demo 钩子）"
    ARGS+=(--demo)
fi

echo "[build_local] v35：Swift 混编交给 XcodeGen 工程（ios/project.yml），委派 ios/toolchain/xcodebuild_ipa.sh"
exec bash "$IOS/toolchain/xcodebuild_ipa.sh" ${ARGS[@]+"${ARGS[@]}"}
