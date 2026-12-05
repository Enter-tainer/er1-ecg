"""伪差检测/剔除回归测试（er1lib.artifact）。

覆盖点：
* 五类伪差各自能被检出（不含漏检）
* 干净信号上**不能**误报（尤其 QRS 不能被当成尖峰——这是第一版的真实 bug）
* clean_ecg 不动干净区
* keep_clean_rr 剔除跨伪差的 RR
* 边界情况（空输入、全 NaN、常值）
"""
from __future__ import annotations

import numpy as np
import pytest

from bridge.synth_ecg import synth_ecg
from er1lib.artifact import (
    DEFAULT_FS,
    ARTIFACT_KINDS,
    clean_ecg,
    detect_artifacts,
    keep_clean_rr,
    segment_quality,
)


def clean_signal(duration=40.0, bpm=60.0, hrv=40.0, noise=0.02):
    return synth_ecg(duration_s=duration, fs=DEFAULT_FS, bpm=bpm, hrv_ms=hrv,
                     noise_mv=noise, baseline_mv=0.0, seed=7)


# ---------------------------------------------------------------- 检出能力
def test_detects_saturation_plateau():
    sig = clean_signal().samples.copy()
    fs = DEFAULT_FS
    a, b = int(15 * fs), int(16.5 * fs)
    sig[a:b] = 1.5                      # 平顶饱和
    rep = detect_artifacts(sig, fs)
    seg = rep.kind_masks["saturation"]
    assert seg[a:b].mean() > 0.9, "饱和平顶应几乎全部命中"
    assert seg[a:b].sum() >= 0.8 * (b - a)


def test_detects_lead_off_flatline():
    sig = clean_signal().samples.copy()
    fs = DEFAULT_FS
    a, b = int(20 * fs), int(21 * fs)
    sig[a:b] = 0.0
    rep = detect_artifacts(sig, fs)
    seg = rep.kind_masks["lead_off"]
    assert seg[a:b].mean() > 0.5
    # 其它区域不应被大量误判
    outside = np.ones(rep.n, dtype=bool)
    outside[a:b] = False
    assert seg[outside].mean() < 0.02


def test_detects_single_sample_spike():
    sig = clean_signal().samples.copy()
    fs = DEFAULT_FS
    i = int(12.5 * fs)
    sig[i] += 5.0
    rep = detect_artifacts(sig, fs)
    seg = rep.kind_masks["spike"]
    assert seg[max(0, i - 2): i + 3].any(), "单点尖峰必须被检出"
    assert seg.sum() <= 12, f"尖峰掩码不应扩散（实际 {seg.sum()} 个样本）"


def test_detects_emg_burst():
    sig = clean_signal().samples.copy()
    fs = DEFAULT_FS
    rng = np.random.default_rng(3)
    a, b = int(25 * fs), int(27 * fs)
    sig[a:b] += rng.normal(0, 0.8, b - a)
    rep = detect_artifacts(sig, fs)
    seg = rep.kind_masks["emg"]
    assert seg[a:b].any(), "肌电爆发应被检出"


def test_detects_baseline_wander():
    sig = clean_signal().samples.copy()
    fs = DEFAULT_FS
    t = np.arange(sig.size) / fs
    sig += 2.5 * np.sin(2 * np.pi * 0.35 * t)
    rep = detect_artifacts(sig, fs)
    assert rep.kind_masks["baseline"].mean() > 0.3
    assert rep.coverage > 0.2


# ---------------------------------------------------------------- 不能误报
def test_no_false_spikes_on_clean_ecg():
    """QRS 每采样点斜率很大，绝不能被判成尖峰（第一版真实 bug）。"""
    sig = clean_signal(duration=60.0).samples
    rep = detect_artifacts(sig, DEFAULT_FS)
    spike = rep.kind_masks["spike"]
    assert spike.sum() <= 3, f"干净心电上尖峰误报 {spike.sum()} 个样本"
    assert spike.mean() < 0.002


def test_clean_signal_low_coverage():
    rep = detect_artifacts(clean_signal(duration=60.0).samples, DEFAULT_FS)
    assert rep.coverage < 0.05, f"干净信号被标记 {rep.coverage:.1%}，误报过高"


# ---------------------------------------------------------------- 修复行为
def test_clean_preserves_clean_region():
    """修复只能动伪差区，干净区必须原样保留。"""
    base = clean_signal(duration=40.0)
    sig = base.samples.copy()
    fs = DEFAULT_FS
    a, b = int(15 * fs), int(16.5 * fs)
    sig[a:b] = 1.5
    cleaned, rep = clean_ecg(sig, fs)
    untouched = np.ones(sig.size, dtype=bool)
    untouched[a - int(0.5 * fs): b + int(0.5 * fs)] = False
    corr = float(np.corrcoef(cleaned[untouched], base.samples[untouched])[0, 1])
    assert corr > 0.995, f"干净区相关系数 {corr:.4f}"
    # 饱和区应被插值成合理值，而不是留着平顶
    assert np.std(cleaned[a + 5:b - 5]) > 1e-3


def test_clean_handles_nan():
    sig = clean_signal(duration=20.0).samples.copy()
    sig[int(5 * DEFAULT_FS): int(5.5 * DEFAULT_FS)] = np.nan
    cleaned, rep = clean_ecg(sig, DEFAULT_FS)
    assert np.all(np.isfinite(cleaned)), "输出不能含 NaN"
    assert rep.kind_masks["lead_off"].sum() > 0


# ---------------------------------------------------------------- RR 剔除
def test_keep_clean_rr_rejects_crossing_artifact():
    sig = clean_signal(duration=30.0).samples.copy()
    fs = DEFAULT_FS
    a, b = int(15 * fs), int(16 * fs)
    sig[a:b] = 1.5
    rep = detect_artifacts(sig, fs)

    # 构造一串 1 s 间隔的假 R 峰
    idx = np.arange(int(0.5 * fs), sig.size, int(fs)).astype(np.float64)
    rr = np.full(idx.size, 1000.0)
    keep = keep_clean_rr(rr, idx, rep)
    assert keep[0] is np.True_ or keep[0]
    # 跨过 [a,b) 的那个 RR 必须被剔除
    crossing = [(i, rr[i]) for i in range(idx.size)
                if idx[i - 1] < b and idx[i] > a]
    assert crossing, "构造数据应至少有一个跨伪差的 RR"
    for i, _ in crossing:
        assert not keep[i], f"第 {i} 个 RR 跨过伪差，应被剔除"
    # 远离伪差的 RR 应保留
    assert keep[-1]


def test_keep_clean_rr_all_clean():
    rep = detect_artifacts(clean_signal(duration=20.0).samples, DEFAULT_FS)
    idx = np.arange(20, rep.n, DEFAULT_FS * 1.0)
    rr = np.full(idx.size, 1000.0)
    keep = keep_clean_rr(rr, idx, rep)
    assert keep.mean() > 0.9


# ---------------------------------------------------------------- 质量分
def test_segment_quality_drops_in_artifact_window():
    sig = clean_signal(duration=20.0).samples.copy()
    fs = DEFAULT_FS
    a, b = int(10 * fs), int(12 * fs)
    sig[a:b] = 1.5
    q = segment_quality(sig, fs, window_s=1.0)
    assert q.size >= 20
    assert q[10] < 0.3, f"伪差窗质量应为低值，实际 {q[10]:.2f}"
    assert q[2] > 0.9, f"干净窗质量应为高值，实际 {q[2]:.2f}"


# ---------------------------------------------------------------- 边界
def test_empty_and_constant_input():
    rep = detect_artifacts([], DEFAULT_FS)
    assert rep.n == 0 and rep.coverage == 0.0
    assert rep.as_dict()["n_segments"] == 0

    rep2 = detect_artifacts(np.zeros(500), DEFAULT_FS)
    assert rep2.n == 500
    cleaned, rep3 = clean_ecg(np.zeros(500), DEFAULT_FS)
    assert np.all(np.isfinite(cleaned))
    # 全常值 = 电极脱落
    assert rep3.kind_masks["lead_off"].any()


def test_report_dict_shape():
    rep = detect_artifacts(clean_signal(duration=10.0).samples, DEFAULT_FS)
    d = rep.as_dict()
    assert set(d) >= {"fs", "n", "duration_s", "coverage", "by_kind", "n_segments"}
    assert isinstance(d["by_kind"], dict)
    assert all(k in ARTIFACT_KINDS for k in d["by_kind"])
