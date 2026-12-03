#!/usr/bin/env python3
"""生成 C 侧交叉验证用的 golden 数据（真值来自 bridge/rpeak.py 的 Python 实现）。

这是在**独立复现** C 侧要比对的输入与期望输出，不依赖任何外部 golden：
  1. 样本：真实心电文本（er1lib/samples/）、合成心电（bridge.synth_ecg）、
     确定性高斯噪声（numpy default_rng(seed)）；
  2. 期望输出：用 bridge/rpeak.py 的**流式** RPeakDetector，按与 C 单测完全相同的
     分块大小推送，逐拍记录 (rr_ms, peak_index)。

产出（提交进仓库，供 macOS 无 Python/scipy 环境下的单测直接读取）：
    tests/golden/<case>.samples.txt   每行一个 mV 值（%.9g，双精度往返无损）
    tests/golden/<case>.rr.txt        每行 "<rr_ms> <peak_index>"（%.9f / %.9f）
    tests/golden/manifest.json        每个 case 的元数据（fs/chunk/n_rr/mean_rr/samples_file）

同一段数据的多个分块变体（chunk=125/25/1）通过 samples_file 复用样本文件，不重复存。

用法（仓库根目录）：
    .venv/Scripts/python.exe ios/core/tests/tools/gen_golden.py      # Windows
    uv run python ios/core/tests/tools/gen_golden.py                 # 任意平台
仅开发期需要 numpy/scipy；运行 `tests/run_tests.sh` 不需要。
"""

from __future__ import annotations

import json
import pathlib
import sys

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent          # ios/core/tests/tools
TESTS = HERE.parent                                     # ios/core/tests
CORE = TESTS.parent                                     # ios/core
REPO = CORE.parents[1]                                  # 仓库根
OUT = TESTS / "golden"

sys.path.insert(0, str(REPO))

from bridge.rpeak import RPeakDetector          # noqa: E402
from bridge.synth_ecg import synth_ecg          # noqa: E402
from er1lib.ecg import parse_ecg_text           # noqa: E402


def run_detector(samples: np.ndarray, fs: float, chunk: int) -> list[tuple[float, float]]:
    """按 chunk 分块喂流式检测器，返回 [(rr_ms, peak_index), ...]（与 C 侧语义一致）。

    Python 的 push() 直接返回本次新增的 RPeak 列表；只有 rr_ms 非 None 的峰
    才对应 C 侧 rpd_rr_cb() 的一次回调，所以这里只收这些。
    """
    det = RPeakDetector(fs=fs)
    out: list[tuple[float, float]] = []
    n = len(samples)
    pos = 0
    while pos < n:
        for p in det.push(samples[pos:pos + chunk]):
            if p.rr_ms is not None:
                out.append((float(p.rr_ms), float(p.index)))
        pos += chunk
    return out


def write_case(name: str, samples: np.ndarray, fs: float, chunk: int,
               extra: dict | None = None, samples_from: str | None = None) -> dict:
    """生成一个 case 的 golden。

    samples_from 非空时复用另一个 case 的样本文件（同一段数据只是分块不同，
    例如 chunk=125 / 25 / 1），避免仓库里重复存大文件。
    """
    OUT.mkdir(parents=True, exist_ok=True)
    rr = run_detector(samples, fs, chunk)
    if samples_from is None:
        samples_file = f"{name}.samples.txt"
        (OUT / samples_file).write_text(
            "\n".join("%.9g" % float(v) for v in samples) + "\n", encoding="utf-8")
    else:
        samples_file = f"{samples_from}.samples.txt"
    (OUT / f"{name}.rr.txt").write_text(
        "\n".join("%.9f %.9f" % (r, i) for r, i in rr) + "\n", encoding="utf-8")
    meta = {
        "name": name,
        "fs": fs,
        "chunk": chunk,
        "n_samples": int(len(samples)),
        "n_rr": len(rr),
        "samples_file": samples_file,
        "mean_rr_ms": round(float(np.mean([r for r, _ in rr])), 6) if rr else None,
        "mean_hr_bpm": round(60000.0 / float(np.mean([r for r, _ in rr])), 6) if rr else None,
    }
    if extra:
        meta.update(extra)
    print(f"  {name:24s} n={len(samples):5d} chunk={chunk:3d} "
          f"n_rr={len(rr):3d} mean_rr={meta['mean_rr_ms']}")
    return meta


def main() -> int:
    cases: list[dict] = []

    # 1) 真实抓包心电（15 s，官方 AI 文本导出；值 = mV × 405 的整数）
    real_txt = REPO / "er1lib" / "samples" / "real_R20210930114104_t10s25s.txt"
    et = parse_ecg_text(real_txt.read_text(encoding="utf-8"))
    real = np.asarray(et.samples, dtype=np.float64)
    print("生成 golden：")
    cases.append(write_case("real_ecgtext", real, 125.0, 125,
                            {"kind": "real_capture", "source": real_txt.name}))
    # 同一段真实数据的其它分块（验证"块大小不变性"）
    cases.append(write_case("real_ecgtext_chunk25", real, 125.0, 25,
                            {"kind": "real_capture", "note": "同 real_ecgtext，仅分块 25"},
                            samples_from="real_ecgtext"))
    cases.append(write_case("real_ecgtext_chunk1", real, 125.0, 1,
                            {"kind": "real_capture", "note": "同 real_ecgtext，逐样本喂"},
                            samples_from="real_ecgtext"))

    # 2) 合成 60 / 75 bpm（20 s）——RR≈1000 / 800 ms
    ecg60 = synth_ecg(duration_s=20.0, bpm=60.0, hrv_ms=0.0, noise_mv=0.02, seed=3)
    cases.append(write_case("synth_060", ecg60.samples, 125.0, 125,
                            {"kind": "synth", "bpm": 60.0, "noise_mv": 0.02}))
    ecg75 = synth_ecg(duration_s=20.0, bpm=75.0, noise_mv=0.02, seed=11)
    cases.append(write_case("synth_075", ecg75.samples, 125.0, 125,
                            {"kind": "synth", "bpm": 75.0, "noise_mv": 0.02}))

    # 3) 纯高斯噪声（20 s）——检测器本身会出少量假峰，但 signal_usable 必须为 False
    rng = np.random.default_rng(7)
    noise = rng.normal(0.0, 0.1, 2500)
    cases.append(write_case("noise_pure", noise, 125.0, 125,
                            {"kind": "noise", "sigma_mv": 0.1, "expect_usable": False}))

    manifest = {
        "generated_by": "bridge/rpeak.py（Python 参考实现，含 scipy 滤波）",
        "generator": "ios/core/tests/tools/gen_golden.py",
        "fs": 125.0,
        "note": "rr.txt 每行 '<rr_ms> <peak_index>'；samples 单位 mV，%.9g 双精度无损",
        "cases": cases,
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    print(f"\n写入 {OUT}（{len(cases)} 个 case）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
