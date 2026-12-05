"""伪差剔除演示 / 自验程序。

跑法（仓库根目录）::

    python -m bridge.artifact_demo            # 默认 90 s
    python -m bridge.artifact_demo --duration 180 --bpm 75

它做三件事：
  1. 合成一段干净心电，注入五类已知伪差（基线漂移 / 肌电 / 饱和 / 脱落 / 尖峰）；
  2. 跑 :func:`er1lib.artifact.detect_artifacts`，按"事件"口径统计召回与误报；
  3. 对比三条链路对 RR / HRV 的影响：
       raw      直接检测（现状）
       cleaned  先信号修复再检测
       rejected 修复 + 剔除跨伪差的 RR（推荐）

输出是一张可以直接贴进报告的表格。
"""

from __future__ import annotations

import argparse
import pathlib
import sys

import numpy as np

# 允许直接 `python bridge/artifact_demo.py`
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from er1lib.artifact import (  # noqa: E402
    DEFAULT_FS,
    clean_ecg,
    detect_artifacts,
    keep_clean_rr,
)


# ---------------------------------------------------------------------------
# 注入伪差
# ---------------------------------------------------------------------------
def add_artifacts(x: np.ndarray, fs: float = DEFAULT_FS):
    """注入五类伪差，返回 ``(新信号, 真值掩码字典)``。"""
    y = x.copy()
    n = y.size
    t = np.arange(n) / fs
    truth: dict[str, np.ndarray] = {}

    def mark(name: str, t0: float, t1: float) -> None:
        a, b = int(t0 * fs), min(n, int(t1 * fs))
        truth.setdefault(name, np.zeros(n, dtype=bool))
        truth[name][a:b] = True
        truth.setdefault("__all__", np.zeros(n, dtype=bool))
        truth["__all__"][a:b] = True

    duration = n / fs
    # 1) 基线漂移 20–35 s（若片段够长），两端做 1 s 余弦淡入淡出
    b0, b1 = 20.0, min(35.0, duration - 5.0)
    if b1 - b0 > 3.0:
        drift = 2.5 * np.sin(2 * np.pi * 0.35 * t)
        env = np.zeros(n)
        env[(t >= b0) & (t < b1)] = 1.0
        ramp = (t >= b0) & (t < b0 + 1.0)
        env[ramp] = 0.5 - 0.5 * np.cos(np.pi * (t[ramp] - b0))
        ramp2 = (t >= b1 - 1.0) & (t < b1)
        env[ramp2] = 0.5 + 0.5 * np.cos(np.pi * (t[ramp2] - (b1 - 1.0)))
        y += drift * env
        mark("baseline", b0, b1)

    # 2) 肌电爆发
    e0, e1 = b1 + 10.0, b1 + 12.0
    if e1 < duration - 2:
        rng = np.random.default_rng(7)
        m = (t >= e0) & (t < e1)
        y[m] += rng.normal(0, 0.8, int(m.sum()))
        mark("emg", e0, e1)

    # 3) 饱和平顶
    s0, s1 = e1 + 13.0, e1 + 14.5
    if s1 < duration - 2:
        m = (t >= s0) & (t < s1)
        y[m] = 1.5
        mark("saturation", s0, s1)

    # 4) 电极脱落（死直线）
    l0, l1 = s1 + 11.0, s1 + 12.0
    if l1 < duration - 1:
        m = (t >= l0) & (t < l1)
        y[m] = 0.0
        mark("lead_off", l0, l1)

    # 5) 单点尖峰
    for ts in (12.5, l1 + 3.0):
        if ts < duration - 1:
            i = int(ts * fs)
            y[i] += 5.0
            y[i + 1] += 1.5
            mark("spike", ts - 0.1, ts + 0.2)
    return y, truth


# ---------------------------------------------------------------------------
# 评估
# ---------------------------------------------------------------------------
def _rr_of(peaks, fs):
    idx = np.array([getattr(p, "index", None) if getattr(p, "index", None) is not None
                    else p.index_int for p in peaks], dtype=np.float64)
    return idx, np.diff(idx) / fs * 1000.0


def run(duration: float = 90.0, bpm: float = 60.0, seed: int = 42) -> int:
    from bridge.rpeak import detect_rpeaks, hrv_metrics
    from bridge.synth_ecg import synth_ecg

    fs = DEFAULT_FS
    clean = synth_ecg(duration_s=duration, fs=fs, bpm=bpm, hrv_ms=40.0,
                      noise_mv=0.02, baseline_mv=0.0, seed=seed)
    truth_r = np.asarray(clean.r_peak_times_ms, dtype=np.float64)
    truth_rr = np.diff(truth_r)
    truth_idx = truth_r * fs / 1000.0        # 毫秒 → 样本下标
    dirty, truth = add_artifacts(clean.samples, fs)

    # ---------- 一、检测能力 ----------
    rep = detect_artifacts(dirty, fs)
    print("=" * 76)
    print("一、伪差检测（召回按“事件”算：真值段内只要有检出即命中）")
    print("=" * 76)
    print(f"时长 {duration:.0f}s   被标记 {rep.coverage * 100:.1f}%   "
          f"段数 {len(rep.segments)}")
    print(f"{'类型':<12}{'真值占比':>10}{'检出占比':>10}{'召回(事件)':>12}{'干净区误报':>12}")
    for kind in ("baseline", "emg", "saturation", "lead_off", "spike"):
        gm = truth.get(kind)
        if gm is None:
            continue
        km = rep.kind_masks.get(kind, np.zeros(rep.n, dtype=bool))
        clean_area = ~truth["__all__"]
        idx = np.flatnonzero(np.diff(np.concatenate(([0], gm.view(np.int8), [0]))))
        runs = list(zip(idx[0::2], idx[1::2]))
        hits = sum(1 for a, b in runs if km[a:b].any())
        recall = hits / max(1, len(runs))
        fpr = float((km & clean_area).sum() / max(1, clean_area.sum()))
        print(f"{kind:<12}{gm.mean() * 100:>9.1f}%{km.mean() * 100:>9.1f}%"
              f"{recall * 100:>11.1f}%{fpr * 100:>11.2f}%")

    # ---------- 二、RR / HRV ----------
    def evaluate(name: str, sig, use_rejection=False, report=None):
        peaks = detect_rpeaks(sig, fs=fs)
        idx, rr = _rr_of(peaks, fs)
        if rr.size == 0:
            print(f"{name:<10} 未检出 RR")
            return
        nearest = np.array([np.argmin(np.abs(truth_idx - v)) for v in idx])
        matched = np.abs(truth_idx[nearest] - idx) < 20
        ok = np.array([matched[i] and matched[i + 1] and nearest[i + 1] == nearest[i] + 1
                       for i in range(rr.size)], dtype=bool)
        if use_rejection and report is not None:
            ok &= keep_clean_rr(rr, idx[1:], report)
        if ok.sum() == 0:
            print(f"{name:<10} 无可用干净 RR")
            return
        err = rr[ok] - truth_rr[nearest[:-1][ok]]
        hrv = hrv_metrics(rr[ok])
        print(f"{name:<10} 拍数={rr.size:>3}  可用RR={ok.sum():>3}  "
              f"MAE={np.mean(np.abs(err)):>6.2f}ms  "
              f"中位={np.median(np.abs(err)):>5.2f}ms  "
              f"SDNN={hrv.get('sdnn_ms', float('nan')):>5.1f}  "
              f"RMSSD={hrv.get('rmssd_ms', float('nan')):>5.1f}")

    print()
    print("=" * 76)
    print("二、对 RR / HRV 的影响（只用干净区 RR 与真值比较）")
    print("=" * 76)
    th = hrv_metrics(truth_rr)
    print(f"{'真值':<10} 拍数={truth_rr.size:>3}"
          f"{'':>16}SDNN={th.get('sdnn_ms', float('nan')):>5.1f}  "
          f"RMSSD={th.get('rmssd_ms', float('nan')):>5.1f}")
    evaluate("raw", dirty)
    cleaned, rep2 = clean_ecg(dirty, fs)
    evaluate("cleaned", cleaned)
    evaluate("rejected", cleaned, use_rejection=True, report=rep2)

    # ---------- 三、修复质量 ----------
    print()
    print("=" * 76)
    print("三、信号修复质量（只看非伪差区——干净区不该被改动）")
    print("=" * 76)
    area = ~truth["__all__"]

    def corr(a, b):
        return float(np.corrcoef(a[area], b[area])[0, 1])

    print(f"伪差信号 vs 干净信号  相关 {corr(dirty, clean.samples):.4f}   "
          f"RMSE {np.sqrt(np.mean((dirty[area] - clean.samples[area]) ** 2)):.4f} mV")
    print(f"修复信号 vs 干净信号  相关 {corr(cleaned, clean.samples):.4f}   "
          f"RMSE {np.sqrt(np.mean((cleaned[area] - clean.samples[area]) ** 2)):.4f} mV")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="ECG 伪差剔除演示")
    ap.add_argument("--duration", type=float, default=90.0)
    ap.add_argument("--bpm", type=float, default=60.0)
    ap.add_argument("--seed", type=int, default=42)
    a = ap.parse_args(argv)
    return run(a.duration, a.bpm, a.seed)


if __name__ == "__main__":
    sys.exit(main())
