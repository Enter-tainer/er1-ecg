#!/usr/bin/env python3
"""对比 C 实现（tests/rr_dump）与 Python 参考实现的逐拍 RR。

支持两种 golden 格式：
  A) 本仓库 tests/golden/：manifest.json + <case>.samples.txt + <case>.rr.txt
  B) 外部/交叉验证格式：manifest.json 内联 "rr": [[rr_ms, peak_index], ...]

用法：
  python3 compare_golden.py --golden <dir> --exe <rr_dump> [--tolerance 0.05]
只依赖标准库（macOS 上无需 numpy/scipy）。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys


def load_cases(golden_dir: str) -> list[dict]:
    man_path = os.path.join(golden_dir, "manifest.json")
    with open(man_path, encoding="utf-8") as f:
        man = json.load(f)
    cases = []
    for c in man.get("cases", []):
        name = c["name"]
        if "rr" in c and c["rr"]:
            rr = [(float(a), float(b)) for a, b in c["rr"]]
            samples = os.path.join(golden_dir, c.get("samples_file", name + ".txt"))
        else:
            with open(os.path.join(golden_dir, name + ".rr.txt"), encoding="utf-8") as f:
                rr = []
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2:
                        rr.append((float(parts[0]), float(parts[1])))
            samples = os.path.join(golden_dir, name + ".samples.txt")
        cases.append({
            "name": name,
            "samples": samples,
            "chunk": int(c.get("chunk", 125)),
            "fs": int(c.get("fs", 125)),
            "rr": rr,
        })
    return cases


def run_c(exe: str, samples: str, chunk: int, fs: int) -> list[tuple[float, float]]:
    out = subprocess.run([exe, samples, "--chunk", str(chunk), "--fs", str(fs)],
                         capture_output=True, text=True, check=True)
    rr = []
    for line in out.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            rr.append((float(parts[0]), float(parts[1])))
    return rr


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--golden", required=True)
    ap.add_argument("--exe", required=True)
    ap.add_argument("--tolerance", type=float, default=0.05, help="|ΔRR| 上限（ms）")
    ap.add_argument("--index-tolerance", type=float, default=0.5, help="|Δindex| 上限（样本）")
    args = ap.parse_args()

    cases = load_cases(args.golden)
    fails = 0
    print(f"{'case':22s} {'py':>4s} {'c':>4s} {'max|dRR|':>10s} {'max|dIdx|':>10s}  结果")
    print("-" * 72)
    for c in cases:
        if not os.path.exists(c["samples"]):
            print(f"{c['name']:22s} 跳过（缺样本 {os.path.basename(c['samples'])}）")
            continue
        try:
            got = run_c(args.exe, c["samples"], c["chunk"], c["fs"])
        except subprocess.CalledProcessError as exc:
            print(f"{c['name']:22s} 运行失败: {exc}")
            fails += 1
            continue
        exp = c["rr"]
        if len(got) != len(exp):
            print(f"{c['name']:22s} {len(exp):4d} {len(got):4d} {'-':>10s} {'-':>10s}  FAIL 拍数不同")
            fails += 1
            continue
        drr = max((abs(a - b) for (a, _), (b, _) in zip(got, exp)), default=0.0)
        didx = max((abs(a - b) for (_, a), (_, b) in zip(got, exp)), default=0.0)
        ok = drr <= args.tolerance and didx <= args.index_tolerance
        if not ok:
            fails += 1
        print(f"{c['name']:22s} {len(exp):4d} {len(got):4d} {drr:10.6f} {didx:10.4f}  "
              f"{'OK' if ok else 'FAIL'}")
    print("-" * 72)
    print(f"共 {len(cases)} 个 case，失败 {fails} 个（阈值 |ΔRR| ≤ {args.tolerance} ms, "
          f"|Δindex| ≤ {args.index_tolerance} 样本）")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
