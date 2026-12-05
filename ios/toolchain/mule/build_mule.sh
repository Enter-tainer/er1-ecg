#!/bin/bash
# =============================================================================
# build_mule.sh —— 在 macOS 上编译 #40 的端到端 CLI `mule`（host 版）
#
# mule = ios/app 下**同一份** SyncStore/Er1FileSyncAdapter/IngestRunner/Uploader
#        + mule 自己的设备模拟器（er1_mule_sim.c）
#        + ios/core/er1_file_sync.c（C 回读引擎，sync-engine 交付）
#        + libecg_ingest_ffi.a（host 构建，rust-ingest 交付）
#
# 用法（在 Mac 上、任意目录）：
#   bash ios/toolchain/mule/build_mule.sh            # 默认 Release 优化
#   MULE_DEBUG=1 bash ios/toolchain/mule/build_mule.sh
#
# 环境变量：
#   MULE_ECG_INGEST_FFI_LIB  FFI 静态库路径（默认 <repo>/rust/target/release/libecg_ingest_ffi.a）
#   MULE_STRICT=1            加 -Werror（默认开；排障时置 0）
#   MULE_DEBUG=1             -O0 -g
#
# 依赖缺失时的行为（**显式告警，绝不假装成功**）：
#   * ios/core/er1_file_sync.h/.c 缺失 → 用 ios/toolchain/mule/vendor 的契约兼容头，
#     但**没有**引擎实现，直接报错退出（引擎是回读的核心，不能 stub）。
#   * libecg_ingest_ffi.a 缺失 → 编入 vendor/ffi_stub.c，mule 能跑 --sync-only，
#     但 full 流程会在「FFI 版本 = tech40-ingest-1」断言处 FAIL（一眼能看出原因）。
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MULE="$HERE"
REPO="$(cd "$MULE/../../.." && pwd)"
APP="$REPO/ios/app"
CORE="$REPO/ios/core"
OUT="$MULE/build"
BIN="$OUT/mule"

STRICT="${MULE_STRICT:-1}"
DEBUG="${MULE_DEBUG:-0}"

echo "== mule 构建 =="
echo "  repo: $REPO"

mkdir -p "$OUT"
rm -f "$OUT"/*.o "$BIN"

WARN=0
INCS=(-I "$APP" -I "$CORE" -I "$CORE/tests" -I "$MULE")

# --- 引擎头文件（契约 §4）：真实实现优先 ---
if [ -f "$CORE/er1_file_sync.h" ]; then
    echo "  engine header: ios/core/er1_file_sync.h（真实）"
else
    echo "!! engine header: ios/core/er1_file_sync.h 不存在 → 用 vendor 兼容头（仅能语法检查）"
    INCS+=(-I "$MULE/vendor")
    WARN=$((WARN + 1))
fi
if [ ! -f "$CORE/er1_file_sync.c" ]; then
    echo "!! 缺少 ios/core/er1_file_sync.c（C 回读引擎），mule 无法链接。" >&2
    echo "   等 sync-engine 交付，或先只做 iOS 侧语法检查：" >&2
    echo "   clang -fsyntax-only -fobjc-arc -isysroot \$(xcrun --sdk iphoneos --show-sdk-path) ..." >&2
    exit 2
fi

# --- FFI 头文件（契约 §2）：真实实现优先 ---
FFI_INC="$REPO/rust/ecg-ingest-ffi/include"
if [ -f "$FFI_INC/ecg_ingest_ffi.h" ]; then
    echo "  ffi header   : rust/ecg-ingest-ffi/include/ecg_ingest_ffi.h（真实）"
    INCS+=(-I "$FFI_INC")
else
    echo "!! ffi header   : rust/ecg-ingest-ffi/include 不存在 → 用 vendor 兼容头"
    INCS+=(-I "$MULE/vendor")
    WARN=$((WARN + 1))
fi

# --- FFI 静态库 ---
FFI_LIB="${MULE_ECG_INGEST_FFI_LIB:-$REPO/rust/target/release/libecg_ingest_ffi.a}"
EXTRA_OBJS=()
LINK_LIBS=()
if [ -f "$FFI_LIB" ]; then
    echo "  ffi lib      : $FFI_LIB"
    LINK_LIBS+=("$FFI_LIB")
else
    echo "!! ffi lib      : 缺 $FFI_LIB → 编入 vendor/ffi_stub.c（--sync-only 仍可用，full 会 FAIL）"
    EXTRA_OBJS+=("$MULE/vendor/ffi_stub.c")
    WARN=$((WARN + 1))
fi

CFLAGS=(-std=c11 -O2 -g0 -Wall -Wextra -Wno-unused-parameter)
OBJCFLAGS=(-fobjc-arc -O2 -g0 -DDEBUG=1 -Wall -Wextra -Wno-unused-parameter)  # -DDEBUG：mule 是测试工具，需要覆盖 env 调试通道
if [ "$DEBUG" = "1" ]; then
    CFLAGS=(-std=c11 -O0 -g3 -Wall -Wextra -Wno-unused-parameter)
    OBJCFLAGS=(-fobjc-arc -O0 -g3 -DDEBUG=1 -Wall -Wextra -Wno-unused-parameter)
fi
# 引擎是别人的代码：mule 构建时对引擎**降级为警告**（它的门禁由 sync-engine 的
# -Wall -Wextra -Werror 构建负责），我们自己的 4 个 ios/app 文件 + mule + 模拟器保持严格。
CFLAGS_ENGINE=("${CFLAGS[@]}")
OBJCFLAGS_STRICT=("${OBJCFLAGS[@]}")
if [ "$STRICT" = "1" ]; then
    CFLAGS_ENGINE=("${CFLAGS_ENGINE[@]}" -Wall -Wextra)
    OBJCFLAGS_STRICT=("${OBJCFLAGS_STRICT[@]}" -Werror)
fi

compile_objc() {
    local src="$1" out="$2" strict="$3"
    local flags=("${OBJCFLAGS[@]}")
    if [ "$strict" = "1" ] && [ "$STRICT" = "1" ]; then flags+=(-Werror); fi
    echo "  cc  $(basename "$src")"
    clang "${flags[@]}" "${INCS[@]}" -c "$src" -o "$out"
}

compile_c() {
    local src="$1" out="$2"
    echo "  cc  $(basename "$src")"
    clang "${CFLAGS[@]}" -Werror "${INCS[@]}" -c "$src" -o "$out"
}

OBJS=()
# ios/app 的 4 个新文件（与 iOS 上完全同一份源码）
for f in SyncStore Er1FileSyncAdapter IngestRunner Uploader; do
    compile_objc "$APP/$f.m" "$OUT/$f.o" 1
    OBJS+=("$OUT/$f.o")
done
compile_objc "$MULE/mule_main.m" "$OUT/mule_main.o" 1
OBJS+=("$OUT/mule_main.o")
# 设备模拟器用 sync-engine 的 ios/core/tests/er1_sim.c（与引擎单测同一套语义；
# 它是别人的测试代码，不套 -Werror）。
if [ -f "$CORE/tests/er1_sim.c" ]; then
    echo "  cc  er1_sim.c（sync-engine 设备模拟器）"
    clang "${CFLAGS_ENGINE[@]}" "${INCS[@]}" -c "$CORE/tests/er1_sim.c" -o "$OUT/er1_sim.o"
    OBJS+=("$OUT/er1_sim.o")
else
    echo "!! 缺少 ios/core/tests/er1_sim.c（设备模拟器），mule 无法链接" >&2
    exit 2
fi
# C 回读引擎（别人的）：-Wall -Wextra，不加 -Werror
echo "  cc  er1_file_sync.c（sync-engine）"
clang "${CFLAGS_ENGINE[@]}" "${INCS[@]}" -c "$CORE/er1_file_sync.c" -o "$OUT/er1_file_sync.o"
OBJS+=("$OUT/er1_file_sync.o")
if [ -f "$CORE/er1_frame.c" ]; then
    echo "  cc  er1_frame.c（共用拆帧器）"
    clang "${CFLAGS_ENGINE[@]}" "${INCS[@]}" -c "$CORE/er1_frame.c" -o "$OUT/er1_frame.o"
    OBJS+=("$OUT/er1_frame.o")
fi
# bash 3.2（macOS 自带）+ `set -u` 下，空数组展开会报 unbound variable，必须显式判长度。
if [ "${#EXTRA_OBJS[@]}" -gt 0 ]; then
    for f in "${EXTRA_OBJS[@]}"; do
        [ -z "$f" ] && continue
        compile_c "$f" "$OUT/$(basename "${f%.c}").o"
        OBJS+=("$OUT/$(basename "${f%.c}").o")
    done
fi

echo "  link mule"
LINK_ARGS=(-framework Foundation -framework Security -framework CoreFoundation -o "$BIN")
if [ "${#LINK_LIBS[@]}" -gt 0 ]; then
    clang "${OBJS[@]}" "${LINK_LIBS[@]}" "${LINK_ARGS[@]}"
else
    clang "${OBJS[@]}" "${LINK_ARGS[@]}"
fi

echo "== 产物：$BIN =="
if [ "$WARN" -gt 0 ]; then
    echo "!! 本次构建有 $WARN 处 fallback（见上面的 !! 行），不能作为最终验收证据" >&2
fi

