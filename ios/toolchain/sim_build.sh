#!/bin/bash
# =============================================================================
# sim_build.sh —— 模拟器 .app 的「旧入口」，v35 起**委派**给 XcodeGen 工程
#
# 为什么改：v33/v34 这里同样是「clang 一条命令 + 手工 swiftc」把 ios/app + ios/core
# 编成 out/sim/ER1RRBridge.app。v35 起工程由 ios/project.yml（XcodeGen）生成，
# 模拟器版与真机版共用同一份工程声明、同一份源码清单、同一套 framework/静态库配置，
# 只有 -sdk 和签名不同 —— 手工 swiftc 步骤已删除。
#
# 用法（Mac，仓库根；与 v34 相同）：
#   bash ios/toolchain/sim_build.sh                 # → out/tech40/sim/ER1RRBridge.app（默认）
#   bash ios/toolchain/sim_build.sh out/sim         # → 指定产物目录（旧约定路径）
#   SIM_SKIP_CARGO=1 bash ios/toolchain/sim_build.sh   # 跳过 cargo（复用已有 sim 静态库）
#
# 默认产物目录是 out/tech40/sim（sim_shots_v34.sh / sim_shots_v35.sh 的默认 APP 路径）。
#
# 退役说明：本脚本不再自己 clang/swiftc。真正干活的是
#   ios/toolchain/xcodebuild_sim.sh  （xcodegen generate + xcodebuild -sdk iphonesimulator）
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
OUT_ARG="${1:-}"

ARGS=()
if [ -n "$OUT_ARG" ]; then
    ARGS+=(--out-dir "$OUT_ARG")
fi

echo "[sim_build] v35：屏幕构建交给 XcodeGen 工程（ios/project.yml），委派 ios/toolchain/xcodebuild_sim.sh"
exec bash "$IOS/toolchain/xcodebuild_sim.sh" ${ARGS[@]+"${ARGS[@]}"}
