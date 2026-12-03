#!/usr/bin/env bash
# run_tests.sh —— ER1 回读引擎一键编译 + 全量测试（Linux / macOS / Git-Bash）
#
# 用法：
#   bash ios/core/tests/run_tests.sh              # 全绿 exit 0
#   bash ios/core/tests/run_tests.sh --verbose    # 打印引擎日志/状态 JSON 样例
#   CC=gcc bash ios/core/tests/run_tests.sh       # 换编译器
#   CFLAGS_EXTRA="-fsanitize=address,undefined" bash ios/core/tests/run_tests.sh
#
# 判定门禁：-std=c99 -Wall -Wextra -Werror，任何警告=失败。
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE="$(cd "${DIR}/.." && pwd)"
CC="${CC:-clang}"
TMPBASE="${TMPDIR:-/tmp}"
BUILD="$(mktemp -d "${TMPBASE%/}/er1-sync-test.XXXXXX")"
EXE="${BUILD}/er1_file_sync_test"
trap 'rm -rf "${BUILD}"' EXIT

# shellcheck disable=SC2206
CFLAGS=(-std=c99 -Wall -Wextra -Werror -O2 ${CFLAGS_EXTRA:-})

echo "== compiler: ${CC}"
echo "== flags   : ${CFLAGS[*]}"
"${CC}" "${CFLAGS[@]}" -I "${CORE}" \
    "${CORE}/er1_frame.c" \
    "${CORE}/er1_file_sync.c" \
    "${DIR}/er1_sim.c" \
    "${DIR}/er1_file_sync_test.c" \
    -o "${EXE}"

echo "== run     : ${EXE} $*"
"${EXE}" "$@"
