#!/usr/bin/env python3
"""gen_sync_vectors.py —— 生成/核对 ios/core/er1_file_sync 的帧对照向量。

三段门禁（任何一段失败 → exit 1）：

1. **Python ↔ 硬编码 hex**：C 测试里写死的 0xE4/0xF1–0xF4 帧，必须与 er1lib
   （Python 参考实现，``er1lib.frame.encode``）逐字节一致。
2. **C ↔ Python（真正执行 C）**：把同一组向量生成成 ``vec_expected.h``，再编译
   一个小的 C 探针（调用 ``er1_sync_build_*`` / ``er1_crc8`` 真算一遍），跑起来
   逐条比对。这样"协议字节漂移"在 C 实现这一侧也能被抓到，而不是只比两份
   Python 侧的字符串。
3. **CRC-8/ATM** 自检向量（``"123456789"`` → 0xF4）。

用法（仓库根目录）：
    python3 ios/core/tests/tools/gen_sync_vectors.py
    # 本机（Windows）没有裸 python3，用 py launcher：
    py -3 ios/core/tests/tools/gen_sync_vectors.py
    # 只跑 Python 段（没有可用 C 编译器时）：
    py -3 ios/core/tests/tools/gen_sync_vectors.py --python-only

输出：
    每个向量的 name / cmd / pkgNo / 长度 / hex；C 探针的逐条 ok/FAIL；最后 PASS/FAIL 汇总。
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
CORE = REPO_ROOT / "ios" / "core"
sys.path.insert(0, str(REPO_ROOT))

from er1lib.frame import encode  # noqa: E402

RID = b"R20261018103000"
EID = b"E20261018103000"


def name16(name: bytes) -> bytes:
    """16 字节文件名（UTF-8，NUL 补齐，超长截断）。"""
    return name[:16].ljust(16, b"\x00")


def u32le(value: int) -> bytes:
    return int(value).to_bytes(4, "little")


# 与 ios/core/tests/er1_file_sync_test.c::test_builders_parsers 里硬编码的向量一致。
# (name, cmd, content, pkgNo, expected_hex)
VECTORS = [
    ("E4_pkg0", 0xE4, b"", 0, "A5E41B0000000009"),
    ("F1_pkg3", 0xF1, b"", 3, "A5F10E0003000078"),
    # docs/ble-protocol.md §4.2 的真实向量：F2/F3/F4（R20261018103000）
    ("F2_R_pkg4", 0xF2, name16(RID) + u32le(0), 4,
     "A5F20D00041400523230323631303138313033303030000000000050"),
    ("F3_off0_pkg5", 0xF3, u32le(0), 5, "A5F30C0005040000000000C8"),
    ("F4_pkg6", 0xF4, b"", 6, "A5F40B00060000D8"),
    ("F3_off4096_pkg7", 0xF3, u32le(4096), 7,
     "A5F30C0007040000100000D3"),
    ("F2_E_off1234_pkg8", 0xF2, name16(EID) + u32le(1234), 8,
     "A5F20D0008140045323032363130313831303330303000D204000029"),
    ("F3_offmax_pkg254", 0xF3, u32le(0xFFFFFFFF), 254,
     "A5F30C00FE0400FFFFFFFF27"),
]

# 额外覆盖：pkgNo 回绕边界（0..254，255 不使用）——仅打印，供人工核对。
EXTRA = [
    ("F3_off0_pkg254", 0xF3, u32le(0), 254),
    ("E4_pkg254", 0xE4, b"", 254),
]

# CRC-8/ATM 自检向量（er1_frame.c 的 poly=0x07/init=0；C 侧也会算一遍）
CRC_VECTORS = [
    ("123456789", b"123456789", 0xF4),
    ("empty", b"", 0x00),
    ("A5", b"\xA5", 0x72),
]

PROBE_C = r"""
/* 自动生成：用 C 实现（er1_sync_build_* / er1_crc8）重算向量并与 Python 侧对照。 */
#include "er1_file_sync.h"
#include "er1_frame.h"

#include <stdio.h>
#include <string.h>

#include "vec_expected.h"

static int g_fail;

static void hexify(const uint8_t *b, size_t n, char *out, size_t cap)
{
    static const char h[] = "0123456789ABCDEF";
    size_t i, p = 0;
    for (i = 0; i < n && p + 2 < cap; i++) {
        out[p++] = h[(b[i] >> 4) & 0xF];
        out[p++] = h[b[i] & 0xF];
    }
    out[p] = '\0';
}

static size_t build(unsigned cmd, unsigned pkg, const char *name,
                    unsigned long off, uint8_t *out)
{
    switch (cmd) {
    case 0xE4:
        return er1_sync_build_battery(out, (uint8_t)pkg);
    case 0xF1:
        return er1_sync_build_file_list(out, (uint8_t)pkg);
    case 0xF2:
        return er1_sync_build_file_open(out, (uint8_t)pkg, name, (uint32_t)off);
    case 0xF3:
        return er1_sync_build_file_read(out, (uint8_t)pkg, (uint32_t)off);
    case 0xF4:
        return er1_sync_build_file_end(out, (uint8_t)pkg);
    default:
        return 0;
    }
}

int main(void)
{
    size_t i;
    char got[256];

    for (i = 0; i < VEC_COUNT; i++) {
        const VecCase *c = &g_vecs[i];
        uint8_t buf[64];
        size_t n;
        memset(buf, 0xCC, sizeof(buf));
        n = build(c->cmd, c->pkg, c->name, c->offset, buf);
        hexify(buf, n, got, sizeof(got));
        if (n != c->len || strcmp(got, c->hex) != 0) {
            printf("FAIL vec %-20s got(%u)=%s want(%u)=%s\n", c->label,
                   (unsigned)n, got, c->len, c->hex);
            g_fail++;
        } else {
            printf("ok   vec %-20s %s\n", c->label, got);
        }
    }
    for (i = 0; i < CRC_COUNT; i++) {
        unsigned crc = er1_crc8(g_crcs[i].data, g_crcs[i].len);
        if (crc != g_crcs[i].crc) {
            printf("FAIL crc %-16s got=0x%02X want=0x%02X\n", g_crcs[i].label,
                   crc, g_crcs[i].crc);
            g_fail++;
        } else {
            printf("ok   crc %-16s 0x%02X\n", g_crcs[i].label, crc);
        }
    }
    /* 解析器边界：16 字节无 NUL 的名字不得被当成合法 R*（防 15/16 字符混淆） */
    {
        uint8_t content[1 + 16];
        Er1FileListInfo li;
        memset(content, 0, sizeof(content));
        content[0] = 1;
        memcpy(content + 1, "R20261018103000X", 16);
        if (er1_sync_parse_file_list(content, sizeof(content), &li) != 0 ||
            li.count != 1 || er1_sync_name_is_record(li.names[0])) {
            printf("FAIL list16 (16-byte name must not be a record)\n");
            g_fail++;
        } else {
            printf("ok   list16 16-byte name kept, not a record\n");
        }
    }
    /* 解析器边界：65 个条目截断到 ER1_SYNC_LIST_MAX(64) 而不是报错 */
    {
        static uint8_t content[1 + 65 * 16];
        Er1FileListInfo li;
        int k;
        memset(content, 0, sizeof(content));
        content[0] = 65;
        for (k = 0; k < 65; k++) {
            char nm[17];
            snprintf(nm, sizeof(nm), "R2026101810%04d", k);
            memcpy(content + 1 + k * 16, nm, 15);
        }
        if (er1_sync_parse_file_list(content, (uint16_t)sizeof(content), &li) != 0 ||
            li.count != 64u) {
            printf("FAIL list65 count=%u (want 64)\n", (unsigned)li.count);
            g_fail++;
        } else {
            printf("ok   list65 count=64 (clamped)\n");
        }
    }
    printf("\n%s (%d failures)\n", g_fail ? "C PROBE FAIL" : "C PROBE PASS",
           g_fail);
    return g_fail ? 1 : 0;
}
"""


def c_literal(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def write_probe_sources(tmp: Path) -> None:
    """把 Python 侧向量写成一个头文件 + 探针源文件（供 C 实现真算）。"""
    lines = [
        "/* 自动生成 by ios/core/tests/tools/gen_sync_vectors.py —— 请勿手改 */",
        "#ifndef ER1_VEC_EXPECTED_H",
        "#define ER1_VEC_EXPECTED_H",
        "",
        "typedef struct {",
        "    const char *label;",
        "    unsigned cmd;",
        "    unsigned pkg;",
        "    const char *name;",
        "    unsigned long offset;",
        "    unsigned len;",
        "    const char *hex;",
        "} VecCase;",
        "",
        "static const VecCase g_vecs[] = {",
    ]
    for label, cmd, content, pkg_no, expected in VECTORS:
        nm = ""
        off = 0
        if cmd == 0xF2 and len(content) >= 20:  # 16B 名字 + u32 LE offset
            nm = content[:16].rstrip(b"\x00").decode("ascii")
            off = int.from_bytes(content[16:20], "little")
        elif cmd == 0xF3 and len(content) >= 4:  # 只有 u32 LE offset
            off = int.from_bytes(content[:4], "little")
        lines.append(
            f'    {{"{label}", 0x{cmd:02X}u, {pkg_no}u, {c_literal(nm)}, '
            f"{off}ul, {len(bytes.fromhex(expected))}u, \"{expected}\"}},"
        )
    lines += [
        "};",
        "#define VEC_COUNT (sizeof(g_vecs) / sizeof(g_vecs[0]))",
        "",
        "typedef struct {",
        "    const char *label;",
        "    const uint8_t *data;",
        "    size_t len;",
        "    unsigned crc;",
        "} CrcCase;",
        "",
        "static const uint8_t g_crc_data_0[] = {0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39};",
        "static const uint8_t g_crc_data_2[] = {0xA5};",
        "static const CrcCase g_crcs[] = {",
    ]
    for idx, (label, data, crc) in enumerate(CRC_VECTORS):
        if len(data) == 0:
            lines.append(f'    {{"{label}", NULL, 0u, 0x{crc:02X}u}},')
        else:
            lines.append(
                f'    {{"{label}", g_crc_data_{idx}, {len(data)}u, 0x{crc:02X}u}},'
            )
    lines += [
        "};",
        "#define CRC_COUNT (sizeof(g_crcs) / sizeof(g_crcs[0]))",
        "",
        "#endif /* ER1_VEC_EXPECTED_H */",
        "",
    ]
    (tmp / "vec_expected.h").write_text("\n".join(lines), encoding="utf-8")
    (tmp / "probe_c.c").write_text(PROBE_C, encoding="utf-8")


def run_c_probe(repo_root: Path) -> int:
    """编译并执行 C 探针；返回失败数（0 = 通过，负数 = 环境问题）。"""
    cc = os.environ.get("CC") or ""
    if not cc:
        for cand in ("clang", "gcc", "cc"):
            found = shutil.which(cand)
            if found:
                cc = found
                break
    if not cc:
        print("\nC probe: SKIPPED (no C compiler found; use --python-only)")
        return -1

    core = repo_root / "ios" / "core"
    # 工作目录放在仓库内（.tmp/），避免受系统临时目录权限/沙箱策略影响。
    tmp = repo_root / ".tmp" / "vecprobe"
    try:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True, exist_ok=True)
        write_probe_sources(tmp)
        exe = tmp / ("probe_c.exe" if os.name == "nt" else "probe_c")
        cmd = [
            cc,
            "-std=c99",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O1",
            "-I",
            str(core),
            str(tmp / "probe_c.c"),
            str(core / "er1_file_sync.c"),
            str(core / "er1_frame.c"),
            "-o",
            str(exe),
        ]
        print("\n== C probe: compile & run（真正执行 C 实现）")
        build = subprocess.run(cmd, capture_output=True, text=True)
        if build.returncode != 0:
            print(build.stdout)
            print(build.stderr)
            print("C PROBE FAIL: compile error")
            return 1
        run = subprocess.run([str(exe)], capture_output=True, text=True)
        sys.stdout.write(run.stdout)
        if run.stderr:
            sys.stdout.write(run.stderr)
        if run.returncode != 0:
            print("C PROBE FAIL: non-zero exit")
            return 1
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--python-only",
        action="store_true",
        help="只跑 Python↔硬编码 hex 对照，不编译/执行 C 探针",
    )
    args = ap.parse_args(argv)

    try:  # Windows 控制台/pwsh 默认 UTF-8；Python 会退回 gbk，显式对齐避免中文乱码
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001 - 旧 Python / 非常规 stdout
        pass

    failures = 0
    print(f"repo root: {REPO_ROOT}")
    print(f"{'name':<20} {'cmd':>4} {'pkg':>4} {'len':>4}  hex")
    for name, cmd, content, pkg_no, expected in VECTORS:
        got = encode(cmd, content, pkg_type=0, pkg_no=pkg_no).hex().upper()
        ok = got == expected
        print(f"{name:<20} 0x{cmd:02X} {pkg_no:>4} {len(bytes.fromhex(expected)):>4}  {got}"
              f"  {'OK' if ok else 'MISMATCH'}")
        if not ok:
            print(f"    expected: {expected}")
            failures += 1

    print("\nextra (仅打印，不进 C 断言):")
    for name, cmd, content, pkg_no in EXTRA:
        got = encode(cmd, content, pkg_type=0, pkg_no=pkg_no).hex().upper()
        print(f"  {name:<20} 0x{cmd:02X} pkg={pkg_no:>3} {got}")

    # CRC-8/ATM 自检向量（er1_frame.h 注释里的约束）
    from er1lib.frame import crc8

    crc = crc8(b"123456789")
    print(f"\nCRC-8/ATM(\"123456789\") = 0x{crc:02X} (期望 0xF4)")
    if crc != 0xF4:
        failures += 1

    if not args.python_only:
        rc = run_c_probe(REPO_ROOT)
        if rc < 0:
            print("提示：设置 CFLAGS/装 clang，或显式用 --python-only 跳过 C 段")
        elif rc != 0:
            failures += rc

    print(f"\n{'PASS' if failures == 0 else 'FAIL'}: {len(VECTORS)} vectors, "
          f"{failures} mismatch"
          f"{'' if args.python_only else '（Python↔硬编码 hex + C 探针）'}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
