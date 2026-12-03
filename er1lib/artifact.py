"""ECG 伪差检测与剔除。

为什么需要
----------
ER1 是单导联干电极贴片，真实佩戴中最常见的五类伪差：

===============  ====================================================
类型             典型成因
===============  ====================================================
baseline         呼吸 / 体位改变引起的 0.1–0.5 Hz 基线漂移
emg              肌肉紧张（刷牙、走路）引入的 20–45 Hz 肌电噪声
saturation       电极接触不良瞬间的放大器饱和（平顶）
lead_off         电极脱落：信号变成一条直线（极低方差）
spike            静电/运动冲击造成的单点大跳变
===============  ====================================================

这些伪差不会让 R 峰检测"报错"，而是让它**悄悄算错 RR**——而 RR 是 HRV 的唯一输入，
一个伪差拍就能把 RMSSD 拉偏几十毫秒。所以正确做法不是"滤得更狠"，而是：

1. **信号域修复**：基线漂移减掉、尖峰钝化、饱和/脱落段线性插值；
2. **样本域标记**：把不可信的区间标出来（``mask``）；
3. **指标域剔除**：跨过 ``mask`` 的 RR 一律不进 HRV（``keep_clean_rr``）。

只用 numpy（scipy 可选，用于零相位滤波；缺失时退化为移动平均）。

典型用法
--------
>>> cleaned, report = clean_ecg(samples, fs=125.0)
>>> print(report.coverage, report.by_kind())
>>> peaks = detect_rpeaks(cleaned, fs=125.0)
>>> keep = keep_clean_rr([p.rr_ms for p in peaks], [p.index for p in peaks], report)
>>> hrv = hrv_metrics([rr for rr, k in zip(rrs, keep) if k])
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

__all__ = [
    "DEFAULT_FS",
    "ARTIFACT_KINDS",
    "ArtifactSegment",
    "ArtifactReport",
    "detect_artifacts",
    "clean_ecg",
    "keep_clean_rr",
    "segment_quality",
]

DEFAULT_FS = 125.0

#: 伪差种类，按"严重程度"从高到低（用于段归类）
ARTIFACT_KINDS: Tuple[str, ...] = (
    "lead_off",    # 电极脱落/直线
    "saturation",  # 放大器饱和
    "spike",       # 单点冲击
    "emg",         # 肌电爆发
    "baseline",    # 基线漂移
)


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class ArtifactSegment:
    """一段被判定为伪差的连续区间（左闭右开，样本下标）。"""

    start: int
    end: int
    kind: str
    score: float = 0.0          # 该段的"强度"（0~1，无量纲）

    @property
    def length(self) -> int:
        return max(0, self.end - self.start)

    def overlaps(self, start: int, end: int) -> bool:
        return self.start < end and start < self.end

    def as_dict(self) -> dict:
        return {"start": self.start, "end": self.end, "kind": self.kind,
                "len": self.length, "score": round(float(self.score), 3)}


@dataclass
class ArtifactReport:
    """一次伪差分析的完整结果。"""

    fs: float
    n: int
    mask: np.ndarray                       #: bool[n]，True = 该样本不可信
    segments: List[ArtifactSegment] = field(default_factory=list)
    kind_masks: Dict[str, np.ndarray] = field(default_factory=dict)
    baseline_mv: np.ndarray = field(default_factory=lambda: np.empty(0))  #: 估计出的基线

    @property
    def duration_s(self) -> float:
        return self.n / self.fs if self.fs else 0.0

    @property
    def coverage(self) -> float:
        """被标为伪差的样本比例。"""
        return float(self.mask.mean()) if self.n else 0.0

    def by_kind(self) -> Dict[str, float]:
        """每种伪差占全部样本的比例。"""
        return {k: float(m.mean()) if self.n else 0.0
                for k, m in self.kind_masks.items()}

    def segments_of(self, kind: str) -> List[ArtifactSegment]:
        return [s for s in self.segments if s.kind == kind]

    def as_dict(self) -> dict:
        return {
            "fs": self.fs,
            "n": self.n,
            "duration_s": round(self.duration_s, 3),
            "coverage": round(self.coverage, 4),
            "by_kind": {k: round(v, 4) for k, v in self.by_kind().items()},
            "n_segments": len(self.segments),
            "segments": [s.as_dict() for s in self.segments[:50]],
        }


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------
def _mad(x: np.ndarray) -> float:
    """中位数绝对偏差（对伪差稳健的尺度估计）。"""
    if x.size == 0:
        return 0.0
    med = float(np.median(x))
    return float(np.median(np.abs(x - med)))


def _robust_sigma(x: np.ndarray) -> float:
    """用 MAD 估计标准差（1.4826 是正态下的换算系数）。"""
    if x.size == 0:
        return 0.0
    return 1.4826 * _mad(x)


def _rolling_window(x: np.ndarray, win: int) -> np.ndarray:
    """滑动窗口视图（不复制），长度 n-win+1。"""
    win = max(1, int(win))
    if win >= x.size:
        return x.reshape(1, -1)
    return np.lib.stride_tricks.sliding_window_view(x, win)


def _rolling_mean(x: np.ndarray, win: int) -> np.ndarray:
    """居中滑动平均（两端用边缘值填充，长度与输入一致）。"""
    win = max(1, int(win))
    if x.size == 0:
        return x.copy()
    if win == 1:
        return x.astype(np.float64, copy=True)
    pad = win // 2
    padded = np.pad(x, (pad, win - 1 - pad), mode="edge")
    view = _rolling_window(padded, win)
    return view.mean(axis=1)


def _inpaint(x: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """把 mask 标出的样本用两侧有效值线性插值填掉（不改动其他样本）。"""
    if x.size == 0 or not mask.any():
        return x
    good = ~mask
    if good.sum() < 2:
        return x
    idx = np.arange(x.size)
    y = x.copy()
    y[mask] = np.interp(idx[mask], idx[good], x[good])
    return y


def _run_mask(flags: np.ndarray, min_len: int = 1) -> np.ndarray:
    """把布尔序列中长度 >= min_len 的连续 True 段保留下来。"""
    out = np.zeros_like(flags, dtype=bool)
    if not flags.any():
        return out
    idx = np.flatnonzero(np.diff(np.concatenate(([0], flags.view(np.int8), [0]))))
    for start, end in zip(idx[0::2], idx[1::2]):
        if end - start >= min_len:
            out[start:end] = True
    return out


def _dilate(mask: np.ndarray, before: int, after: int) -> np.ndarray:
    """向前后各扩张若干样本（保护伪差边缘的滤波拖尾）。"""
    if not mask.any():
        return mask
    out = mask.copy()
    if before > 0:
        out[before:] |= mask[:-before]
    if after > 0:
        out[:-after] |= mask[after:]
    return out


def _extract_segments(mask: np.ndarray, kind: str, scores: Optional[np.ndarray] = None,
                      ) -> List[ArtifactSegment]:
    """把布尔掩码拆成连续段。"""
    segs: List[ArtifactSegment] = []
    if not mask.any():
        return segs
    idx = np.flatnonzero(np.diff(np.concatenate(([0], mask.view(np.int8), [0]))))
    for start, end in zip(idx[0::2], idx[1::2]):
        score = float(np.max(scores[start:end])) if scores is not None and end > start else 0.0
        segs.append(ArtifactSegment(int(start), int(end), kind, score))
    return segs


def _bandpass(x: np.ndarray, fs: float, lo: float, hi: float, order: int = 2) -> np.ndarray:
    """零相位带通；scipy 不可用时退化为差分（高通近似）。"""
    try:
        from scipy.signal import butter, sosfiltfilt  # 局部导入，缺依赖不致命
    except Exception:  # pragma: no cover - 环境无 scipy
        return np.diff(x, prepend=x[:1])
    nyq = fs / 2.0
    lo_n = max(1e-4, lo / nyq)
    hi_n = min(0.99, hi / nyq)
    if lo_n >= hi_n:
        return x - _rolling_mean(x, int(fs))
    sos = butter(order, [lo_n, hi_n], btype="bandpass", output="sos")
    return sosfiltfilt(sos, x)


def _lowpass(x: np.ndarray, fs: float, cutoff: float, order: int = 3) -> np.ndarray:
    """零相位低通（估计基线用）。scipy 不可用时退化为移动平均。"""
    try:
        from scipy.signal import butter, sosfiltfilt
    except Exception:  # pragma: no cover
        return _rolling_mean(x, max(3, int(fs / max(cutoff, 1e-6))))
    nyq = fs / 2.0
    wn = max(1e-4, min(0.99, cutoff / nyq))
    if x.size < 3 * (2 * order + 1):
        return _rolling_mean(x, max(3, int(fs / max(cutoff, 1e-6))))
    sos = butter(order, wn, btype="lowpass", output="sos")
    return sosfiltfilt(sos, x)


def _highpass(x: np.ndarray, fs: float, cutoff: float, order: int = 2) -> np.ndarray:
    """零相位高通（用于去基线漂移）。"""
    try:
        from scipy.signal import butter, sosfiltfilt
    except Exception:  # pragma: no cover
        return x - _rolling_mean(x, int(fs))
    nyq = fs / 2.0
    wn = max(1e-4, min(0.99, cutoff / nyq))
    sos = butter(order, wn, btype="highpass", output="sos")
    # 太短的数据 filtfilt 会炸，退化成移动平均
    if x.size < 3 * (2 * order + 1):
        return x - _rolling_mean(x, max(3, int(fs)))
    return sosfiltfilt(sos, x)


# ---------------------------------------------------------------------------
# 各类伪差检测
# ---------------------------------------------------------------------------
def _detect_lead_off(x: np.ndarray, fs: float) -> Tuple[np.ndarray, np.ndarray]:
    """电极脱落：200 ms 窗内标准差几乎为 0（信号是死直线）。"""
    win = max(3, int(round(0.2 * fs)))
    view = _rolling_window(x, win)
    std = view.std(axis=1)
    # 以整段信号的稳健尺度做参考；全零信号也有意义（std 都是 0）
    ref = max(_robust_sigma(x), 1e-3)
    local = np.zeros(x.size, dtype=bool)
    flat = std < max(1e-3, 0.02 * ref)
    half = win // 2
    local[half: half + flat.size] = flat
    local = _run_mask(local, min_len=max(2, int(0.15 * fs)))
    score = np.zeros(x.size)
    if local.any():
        inv = 1.0 - np.clip(std / max(ref, 1e-9), 0.0, 1.0)
        score[half: half + inv.size] = inv
    return local, score


def _detect_saturation(x: np.ndarray, fs: float) -> Tuple[np.ndarray, np.ndarray]:
    """放大器饱和：连续多个样本**完全相同**（平顶），且贴着局部极值。

    不能拿全段最大/最小值当判据——一个更大的运动尖峰会把全局极值带跑，
    真正的饱和平顶就抓不到了。所以看"零差分 + 局部范围"。
    """
    mask = np.zeros(x.size, dtype=bool)
    score = np.zeros(x.size)
    n = x.size
    if n < 4:
        return mask, score
    d = np.diff(x)
    zero = np.abs(d) <= 1e-9
    # 找连续零差分的 run（run 的长度 = 样本数 - 1）
    idx = np.flatnonzero(np.diff(np.concatenate(([0], zero.view(np.int8), [0]))))
    min_run = max(2, int(0.008 * fs))
    half = max(1, int(0.5 * fs))
    for a, b in zip(idx[0::2], idx[1::2]):
        run_len = b - a + 1                     # 含两端样本
        if run_len < min_run:
            continue
        lo_l = max(0, a - half)
        hi_l = min(n, b + half)
        seg = x[lo_l:hi_l]
        rng = float(seg.max() - seg.min())
        if rng <= 0:
            continue
        v = float(np.median(x[a:b + 1]))
        # 贴着局部上沿或下沿 → 判饱和
        if v >= seg.max() - 0.02 * rng or v <= seg.min() + 0.02 * rng:
            mask[a:b + 1] = True
            score[a:b + 1] = 1.0
    return mask, score


def _detect_spike(x: np.ndarray, fs: float) -> Tuple[np.ndarray, np.ndarray]:
    """单点冲击：相对邻域中值的大残差，**且宽度只有 1–3 个样本**。

    踩过的坑：一开始用"一阶差分 > 8σ"判，结果**每个 QRS 都被判成尖峰**
    （R 波上升沿每采样点斜率 0.4–0.5 mV，远大于 8σ≈0.16 mV），
    误报率 6.3%，进而把 RR 成片剔除。QRS 与尖峰的真正区别是**宽度**：
    QRS 约 60–100 ms（8–12 个样本），静电/运动冲击只有 1–3 个样本。
    """
    mask = np.zeros(x.size, dtype=bool)
    score = np.zeros(x.size)
    n = x.size
    if n < 8:
        return mask, score

    # 5 点中值滤波当"局部基线"，残差 = 信号 - 局部基线
    med5 = x.copy()
    if n >= 5:
        med5[2:-2] = np.median(_rolling_window(x, 5), axis=1)
    resid = x - med5
    sigma = _robust_sigma(resid)
    # 绝对下限 1.5 mV：宁可漏掉小尖峰，也不能误伤 QRS（误伤会连带剔掉 RR）
    thr = max(35.0 * sigma, 1.5)

    hit = np.abs(resid) > thr
    if not hit.any():
        return mask, score
    idx = np.flatnonzero(np.diff(np.concatenate(([0], hit.view(np.int8), [0]))))
    for a, b in zip(idx[0::2], idx[1::2]):
        if (b - a) <= 3:                    # 只有窄的才算尖峰
            lo, hi = max(0, a - 1), min(n, b + 1)
            mask[lo:hi] = True
            score[lo:hi] = np.clip(np.max(np.abs(resid[a:b])) / (3.0 * thr), 0.0, 1.0)
    return mask, score


def _detect_emg(x: np.ndarray, fs: float) -> Tuple[np.ndarray, np.ndarray]:
    """肌电爆发：25–45 Hz 能量**占比**高、且能持续 200 ms 以上。

    关键是不能只看高频能量绝对大小——QRS 本身在 25–45 Hz 也有能量，
    按绝对值判会把每个心搏都标成肌电（第一版就是这么错的）。
    肌电的特征是：一个窗口里高频能量**占总能量比例**高，而且持续久。
    """
    mask = np.zeros(x.size, dtype=bool)
    score = np.zeros(x.size)
    hi_cut = min(45.0, fs * 0.45)
    if x.size < int(0.4 * fs) or hi_cut <= 26.0:
        return mask, score

    bp = _bandpass(x, fs, 25.0, hi_cut, order=2)
    win = max(3, int(round(0.1 * fs)))
    hf = (_rolling_window(bp, win) ** 2).mean(axis=1)
    # 去掉基线后的总能量（0.2 s 均值当直流）
    ac = x - _rolling_mean(x, max(3, int(0.2 * fs)))
    tot = (_rolling_window(ac, win) ** 2).mean(axis=1)
    if hf.size == 0 or tot.size == 0:
        return mask, score
    eps = 1e-12
    ratio = hf / np.maximum(tot, eps)
    med_hf = float(np.median(hf))
    # 白噪声在 25–45 Hz 只占全部功率约 1/3，所以阈值要低于 0.5；
    # QRS 能量集中在 10–25 Hz，占比通常 < 0.25，这样能分开两者。
    hit = (ratio > 0.22) & (hf > max(med_hf * 2.5, 1e-6))
    half = win // 2
    local = np.zeros(x.size, dtype=bool)
    local[half: half + hit.size] = hit
    # 肌电是"一段"噪声，不是单个心搏：要求 >= 150 ms
    mask = _run_mask(local, min_len=max(4, int(0.15 * fs)))
    if mask.any():
        r = np.clip((ratio - 0.22) / 0.78, 0.0, 1.0)
        r = np.where(hf > med_hf * 3.0, r, 0.0)
        score[half: half + r.size] = np.maximum(score[half: half + r.size], r)
    return mask, score


def _detect_baseline(x: np.ndarray, fs: float) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """基线漂移：低于 0.7 Hz 的慢变成分超出稳健尺度。

    返回 (掩码, 分数, 估计出的基线)。
    """
    # 基线估计用 0.7 Hz 零相位低通，而不是滑动平均：
    # 1.2 s 滑动平均对 0.35 Hz 的漂移只有 0.73 倍增益（sinc 衰减），
    # 估出来偏小 → 扣完还残留 0.67 mV。低通在通带内增益≈1，不衰减。
    baseline = _lowpass(x, fs, 0.7, order=3)
    resid = x - baseline
    dev = np.abs(baseline - float(np.median(baseline)))
    # 阈值必须相对**心电幅度**定，不能相对 resid 的 MAD——
    # 整段都漂移时 resid 里还留着漂移本身，MAD 会把阈值抬到漂移幅度之上，
    # 结果永远检不出来（第一版就是这么错的：阈值 2.06 > 漂移 1.86）。
    amp = float(np.percentile(np.abs(resid), 99)) if resid.size else 0.0
    thr = max(0.4, 0.25 * amp)           # 下限 0.4 mV，或 R 波幅度的 25%
    hit = dev > thr
    mask = _run_mask(hit, min_len=max(3, int(0.4 * fs)))
    score = np.clip(dev / max(thr * 3.0, 1e-9), 0.0, 1.0)
    return mask, score, baseline


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def detect_artifacts(samples: Sequence[float] | np.ndarray,
                     fs: float = DEFAULT_FS,
                     *,
                     kinds: Optional[Sequence[str]] = None) -> ArtifactReport:
    """检测五类伪差，返回样本级掩码 + 分段列表。

    :param samples: 心电样本（mV 或 ADC 原始值都行，算法对尺度不敏感）
    :param fs: 采样率
    :param kinds: 只检测指定种类（默认全检）
    """
    x = np.asarray(samples, dtype=np.float64).ravel()
    n = x.size
    report = ArtifactReport(fs=float(fs), n=n, mask=np.zeros(n, dtype=bool))
    if n == 0:
        return report

    # 含 NaN 的段直接判为不可信（ER1 的 0x7FFF 无效点会走到这里）
    nan_mask = ~np.isfinite(x)
    if nan_mask.any():
        report.kind_masks["lead_off"] = nan_mask
        report.mask |= nan_mask
    x = np.where(nan_mask, np.nanmedian(x) if np.isfinite(x).any() else 0.0, x)

    wanted = tuple(kinds) if kinds is not None else ARTIFACT_KINDS
    detectors = {
        "lead_off": lambda: _detect_lead_off(x, fs),
        "saturation": lambda: _detect_saturation(x, fs),
        "spike": lambda: _detect_spike(x, fs),
        "emg": lambda: _detect_emg(x, fs),
    }

    for kind in ("lead_off", "saturation", "spike", "emg"):
        if kind not in wanted:
            continue
        mask, score = detectors[kind]()
        if kind in report.kind_masks:
            mask = mask | report.kind_masks[kind]
        report.kind_masks[kind] = mask
        report.mask |= mask
        report.segments.extend(_extract_segments(mask, kind, score))

    if "baseline" in wanted:
        # 关键顺序问题：必须在**填平饱和/脱落段之后**再估基线。
        # 否则 1.5 mV 的饱和平顶会被 0.7 Hz 低通当成基线漂移吸收，
        # 进而在饱和段两侧各 0.15 s 的干净区里硬扣掉 0.69 mV（实测）。
        heavy_fix = np.zeros(n, dtype=bool)
        for k in ("lead_off", "saturation"):
            heavy_fix |= report.kind_masks.get(k, np.zeros(n, dtype=bool))
        x_est = _inpaint(x, heavy_fix)
        bmask, bscore, baseline = _detect_baseline(x_est, fs)
        report.baseline_mv = baseline
        report.kind_masks["baseline"] = bmask
        report.mask |= bmask
        report.segments.extend(_extract_segments(bmask, "baseline", bscore))

    # 段按时间排序，方便人读
    report.segments.sort(key=lambda s: s.start)
    report.mask = _dilate(report.mask, before=1, after=1)
    return report


def clean_ecg(samples: Sequence[float] | np.ndarray,
              fs: float = DEFAULT_FS) -> Tuple[np.ndarray, ArtifactReport]:
    """修复心电信号：去基线 → 插值饱和/脱落 → 钝化尖峰。

    返回 ``(cleaned, report)``。``report.mask`` 标记的是**修复前**不可信的区间，
    下游做 RR/HRV 时应当据此剔除。
    """
    x = np.asarray(samples, dtype=np.float64).ravel()
    report = detect_artifacts(x, fs)
    if x.size == 0:
        return x.copy(), report

    # 1) NaN 先补掉，否则滤波会污染整段
    bad_nan = ~np.isfinite(x)
    y = x.copy()
    if bad_nan.any():
        good = np.flatnonzero(~bad_nan)
        if good.size >= 2:
            y[bad_nan] = np.interp(np.flatnonzero(bad_nan), good, x[good])
        else:
            y[bad_nan] = 0.0

    # 2) 去基线漂移：**只在被判定为漂移的区间**减，干净区一个样本都不动
    #    （第一版对整段做 0.7 Hz 高通，把 P/T 波的低频成分也削了，
    #      结果"修复后"与干净信号的相关系数反而从 0.995 掉到 0.869）
    base = report.baseline_mv
    bmask = report.kind_masks.get("baseline", np.zeros(y.size, dtype=bool))
    if base.size == y.size and bmask.any():
        corr = base - float(np.median(base))
        # 权重严格限制在掩码内（不做外扩平滑）：
        # 外扩会把修正量渗到干净区，虽然只有 ±0.125 s，却足以让
        # "修复后与干净信号的相关系数"从 0.995 掉到 0.975。
        weight = bmask.astype(np.float64) * (np.abs(corr) > 0.3)
        y = y - corr * weight

    # 3) 饱和 / 脱落段线性插值（只在段内插，用两侧有效样本）
    fix = report.kind_masks.get("saturation", np.zeros(x.size, dtype=bool)) | \
        report.kind_masks.get("lead_off", np.zeros(x.size, dtype=bool))
    if fix.any() and (~fix).sum() >= 2:
        idx = np.arange(y.size)
        y[fix] = np.interp(idx[fix], idx[~fix], y[~fix])

    # 4) 尖峰钝化：只在中值滤波与原始值差很大的点上替换，避免动 QRS
    spike = report.kind_masks.get("spike", np.zeros(x.size, dtype=bool))
    if spike.any() and y.size >= 3:
        med3 = np.copy(y)
        med3[1:-1] = np.median(np.stack([y[:-2], y[1:-1], y[2:]]), axis=0)
        y[spike] = med3[spike]

    return y, report


def keep_clean_rr(rr_ms: Sequence[Optional[float]],
                  peak_index: Sequence[float],
                  report: ArtifactReport,
                  *,
                  margin_s: float = 0.12) -> np.ndarray:
    """判断每个 RR 是否"干净"——跨过伪差区间的 RR 一律不用。

    :param rr_ms: 每个 R 峰的 RR（第一个可以是 None/NaN）
    :param peak_index: 每个 R 峰的样本下标
    :param report: :func:`detect_artifacts` 的结果
    :param margin_s: 区间两侧的额外保护带（秒）
    :return: bool 数组，True = 这个 RR 可以进 HRV
    """
    rr = np.asarray([np.nan if v is None else float(v) for v in rr_ms], dtype=np.float64)
    idx = np.asarray(list(peak_index), dtype=np.float64)
    keep = np.ones(rr.size, dtype=bool)
    if not np.isfinite(rr).any():
        return keep
    margin = int(round(margin_s * report.fs))
    heavy = np.zeros(report.n, dtype=bool)
    for kind in ("lead_off", "saturation", "spike", "emg"):
        heavy |= report.kind_masks.get(kind, np.zeros(report.n, dtype=bool))
    if not heavy.any():
        return keep

    # 段起点/终点，二分查找每个 RR 覆盖的区间
    starts = np.flatnonzero(np.diff(np.concatenate(([0], heavy.view(np.int8), [0]))) == 1)
    ends = np.flatnonzero(np.diff(np.concatenate(([0], heavy.view(np.int8), [0]))) == -1)
    if starts.size == 0:
        return keep

    for i in range(rr.size):
        if not np.isfinite(rr[i]) or i == 0:
            keep[i] = np.isfinite(rr[i])
            continue
        a = int(round(idx[i - 1])) - margin
        b = int(round(idx[i])) + margin
        # 与任何伪差段相交 → 这个 RR 不可信
        j0 = np.searchsorted(ends, a)
        if j0 < starts.size and starts[j0] < b:
            keep[i] = False
        elif j0 - 1 >= 0 and ends[j0 - 1] > a:
            keep[i] = False
    return keep


def segment_quality(samples: Sequence[float] | np.ndarray,
                    fs: float = DEFAULT_FS,
                    *,
                    window_s: float = 1.0) -> np.ndarray:
    """逐窗信号质量（0~1），1 = 干净。按 1 秒窗滑动。"""
    rep = detect_artifacts(samples, fs)
    n = rep.n
    win = max(1, int(round(window_s * fs)))
    if n == 0:
        return np.empty(0)
    n_win = int(math.ceil(n / win))
    q = np.zeros(n_win)
    for i in range(n_win):
        lo, hi = i * win, min(n, (i + 1) * win)
        if hi <= lo:
            continue
        bad = float(rep.mask[lo:hi].mean())
        q[i] = max(0.0, 1.0 - bad)
    return q
