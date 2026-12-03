"""合成 125 Hz 单导联心电：给单测与 ``mock`` 数据源用，不碰真机。

合成模型（"P-QRS-T 高斯叠加"）：每一拍在 R 峰时刻 ``t_r`` 上叠加几个高斯成分——

======  ==========  ===========  ======
成分     相对位置     宽度 sigma   幅度
======  ==========  ===========  ======
P        −160 ms     25 ms        0.12 mV
Q        −20 ms      8 ms        −0.15 mV
R         0 ms       10 ms        1.00 mV
S        +22 ms      9 ms        −0.25 mV
T        +240 ms     60 ms        0.25 mV
======  ==========  ===========  ======

再叠加**基线漂移**（0.3 Hz 正弦）、**白噪声**，并按 ``hrv_ms`` 对 RR 做正弦调制
（模拟呼吸性窦性心律不齐 RSA），以便单测能同时验证"RR 检测"与"HRV 指标"。

为什么不用 neurokit2 生成：`bridge` 的目标运行环境是树莓派，运行时只需
numpy + scipy；neurokit2 只在测试里做可选交叉验证（没装就跳过）。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import List, Sequence, Tuple

import numpy as np

__all__ = ["SynthEcg", "synth_ecg", "beat_times_s"]

#: 默认采样率（ER1 实时流与 .dat 都是 125 Hz）
DEFAULT_FS = 125.0

#: (相对 R 峰偏移秒, sigma 秒, 幅度 mV) —— 单导联 II 的近似形态
_WAVES: Tuple[Tuple[float, float, float], ...] = (
    (-0.160, 0.025, 0.12),   # P
    (-0.020, 0.008, -0.15),  # Q
    (0.000, 0.010, 1.00),    # R
    (0.022, 0.009, -0.25),   # S
    (0.240, 0.060, 0.25),    # T
)


@dataclass(frozen=True)
class SynthEcg:
    """一段合成心电。"""

    samples: np.ndarray          #: mV，长度 = round(duration*fs)
    r_peak_times_ms: np.ndarray  #: 真实 R 峰时刻（ms，相对首样本）
    fs: float                    #: 采样率 Hz
    bpm: float                   #: 平均心率
    hrv_ms: float                #: RR 的窦性调制幅度（ms，峰峰值的一半）

    @property
    def r_peak_indices(self) -> np.ndarray:
        """真实 R 峰在样本网格上的（亚采样）位置。"""
        return self.r_peak_times_ms * self.fs / 1000.0

    def truth_rr_ms(self) -> np.ndarray:
        """相邻真实 R 峰的 RR（ms）。"""
        t = np.asarray(self.r_peak_times_ms, dtype=np.float64)
        return np.diff(t)


def beat_times_s(
    duration_s: float = 10.0,
    bpm: float = 60.0,
    hrv_ms: float = 0.0,
    hrv_period_s: float = 5.0,
    start_s: float = 0.3,
) -> List[float]:
    """生成 R 峰时刻序列（秒）。

    :param duration_s: 片段时长
    :param bpm: 平均心率（用基础 RR = 60000/bpm ms 起算）
    :param hrv_ms: RR 的正弦调制幅度（ms）。``60`` ⇒ RR 在 base±60 ms 之间摆动
    :param hrv_period_s: 调制周期（秒）；呼吸性窦性心律不齐一般 3–6 s
    :param start_s: 首个 R 峰相对片段起点的时间
    """
    if bpm <= 0:
        raise ValueError("bpm 必须 > 0")
    if duration_s <= 0:
        raise ValueError("duration_s 必须 > 0")
    base_rr_ms = 60000.0 / float(bpm)
    out: List[float] = []
    t = float(start_s)
    while t < duration_s:
        out.append(t)
        # 用当前时刻的调制相位决定下一拍间隔，保证 RR 平滑变化
        phase = 2.0 * math.pi * (t / hrv_period_s)
        rr_ms = base_rr_ms + float(hrv_ms) * math.sin(phase)
        # 生理下限保护：RR 不低于 200 ms（300 bpm）
        rr_ms = max(200.0, rr_ms)
        t += rr_ms / 1000.0
    return out


def synth_ecg(
    duration_s: float = 10.0,
    fs: float = DEFAULT_FS,
    bpm: float = 60.0,
    hrv_ms: float = 0.0,
    hrv_period_s: float = 5.0,
    noise_mv: float = 0.02,
    baseline_mv: float = 0.10,
    start_s: float = 0.3,
    seed: int = 0,
) -> SynthEcg:
    """合成一段 125 Hz 心电（mV）。

    :param duration_s: 时长（秒）
    :param fs: 采样率（Hz），默认 125
    :param bpm: 平均心率
    :param hrv_ms: RR 调制幅度（ms），0 表示恒定心率
    :param noise_mv: 高斯白噪声标准差（mV）
    :param baseline_mv: 0.3 Hz 基线漂移幅度（mV）
    :param seed: 随机种子（可复现）
    """
    fs = float(fs)
    n = int(round(duration_s * fs))
    if n <= 0:
        raise ValueError("duration_s*fs 必须至少 1 个样本")
    t = np.arange(n, dtype=np.float64) / fs

    beats = beat_times_s(duration_s, bpm=bpm, hrv_ms=hrv_ms,
                         hrv_period_s=hrv_period_s, start_s=start_s)
    sig = np.zeros(n, dtype=np.float64)
    for tb in beats:
        for offset_s, sigma_s, amp_mv in _WAVES:
            center = tb + offset_s
            if sigma_s <= 0:
                continue
            # 只在中心 ±6 sigma 内叠加，避免无谓的整段计算
            lo = max(0, int(math.floor((center - 6 * sigma_s) * fs)))
            hi = min(n, int(math.ceil((center + 6 * sigma_s) * fs)) + 1)
            if lo >= hi:
                continue
            tt = t[lo:hi]
            sig[lo:hi] += amp_mv * np.exp(-0.5 * ((tt - center) / sigma_s) ** 2)

    rng = np.random.default_rng(int(seed))
    if noise_mv > 0:
        sig += rng.normal(0.0, float(noise_mv), size=n)
    if baseline_mv != 0.0:
        phase = rng.uniform(0.0, 2.0 * math.pi)
        sig += float(baseline_mv) * np.sin(2.0 * math.pi * 0.3 * t + phase)

    return SynthEcg(
        samples=sig.astype(np.float64),
        r_peak_times_ms=np.asarray(beats, dtype=np.float64) * 1000.0,
        fs=fs,
        bpm=float(bpm),
        hrv_ms=float(hrv_ms),
    )


def _self_check() -> None:  # pragma: no cover - 手工自检用
    """``python -m bridge.synth_ecg`` 时跑一下，确认合成数据形状正常。"""
    for bpm in (45.0, 60.0, 90.0, 120.0):
        ecg = synth_ecg(duration_s=10.0, bpm=bpm)
        beats = len(ecg.r_peak_times_ms)
        print(f"bpm={bpm:5.1f}  samples={len(ecg.samples):5d}  beats={beats:3d}  "
              f"rr_mean={np.mean(ecg.truth_rr_ms()):7.2f} ms  "
              f"mv=[{ecg.samples.min():.3f}, {ecg.samples.max():.3f}]")


if __name__ == "__main__":  # pragma: no cover
    _self_check()
