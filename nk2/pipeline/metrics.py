"""指标口径与公式（唯一来源 = `nk2/SPEC.md` §3）。

原则
----
* **阈值全部集中在这里**，流水线里不出现魔数。
* 每个指标一个函数，纯 numpy，可单测。
* 算不出来返回 ``None``（入库为 NULL），绝不返回 0 冒充。
* 参考口径：Task Force of ESC/NASPE 1996（HRV 时域/频域标准）、Kubios 常用实现。
  注意本设备 **125 Hz 单导**，R 峰整数索引把 RR 量化到 8 ms；:func:`refine_peaks`
  用抛物线插值把分辨率降到亚采样级，两个版本都出（见 `note`）。
"""
from __future__ import annotations

import numpy as np

# ---- 采样与分窗 ----------------------------------------------------------
FS = 125                      # Hz
WINDOW_S = 300.0              # 分析窗 300 s
GUARD_S = 5.0                 # chunk 边界 guard
RR_QUANTUM_MS = 1000.0 / FS   # 8 ms：整数索引下的 RR 量化步长

# ---- NN 过滤口径 ---------------------------------------------------------
NN_MIN_MS = 250.0
NN_MAX_MS = 2500.0
MEDIAN_WIN = 31               # 滑动中位数拍数
MEDIAN_TOL = 0.50             # 偏离局部中位数 ±50% 判为异常

# ---- 事件口径 ------------------------------------------------------------
ECTOPIC_SHORT = 0.85          # rr < 0.85 × 局部中位数
ECTOPIC_LONG = 1.10           # 且下一拍 > 1.10 × 局部中位数
PAUSE_MS = 2000.0
PAUSE_STRICT_MS = 3000.0
TACHY_BPM = 100.0
BRADY_BPM = 50.0
IRREG_WINDOW_S = 30.0
IRREG_PNN50 = 40.0            # %
IRREG_CV = 10.0               # %
IRREG_MIN_BEATS = 20

# ---- 质量口径 ------------------------------------------------------------
QUALITY_MIN = 0.70            # nk.ecg_quality 平均分下限
FLAT_FRAC_MAX = 0.05
MIN_BEATS_PER_WINDOW = 60

# ---- HTI/TINN 直方图 bin ------------------------------------------------
HTI_BIN_MS = 1000.0 / 128.0   # 7.8125 ms（HRV 标准）


# ==========================================================================
# R 峰精化 / RR
# ==========================================================================
def refine_peaks(cleaned: np.ndarray, peaks: np.ndarray) -> np.ndarray:
    """抛物线插值把整数 R 峰索引细化到亚采样精度（返回单位：样本数，float）。

    对每个峰用 ``y[k-1], y[k], y[k+1]`` 拟合抛物线，顶点偏移
    ``δ = 0.5(y[k-1] - y[k+1]) / (y[k-1] - 2y[k] + y[k+1])``，截断到 ±1 样本。
    对 R 峰（曲率极大）这是标准做法；能把 8 ms 的 RR 量化误差降到 ~1–2 ms。
    """
    peaks = np.asarray(peaks, dtype=np.int64)
    if peaks.size == 0:
        return peaks.astype(float)
    ok = (peaks > 0) & (peaks < cleaned.size - 1)
    y0 = cleaned[np.clip(peaks - 1, 0, cleaned.size - 1)]
    y1 = cleaned[peaks]
    y2 = cleaned[np.clip(peaks + 1, 0, cleaned.size - 1)]
    denom = y0 - 2.0 * y1 + y2
    delta = np.zeros(peaks.size, dtype=float)
    good = ok & (np.abs(denom) > 1e-12)
    delta[good] = 0.5 * (y0[good] - y2[good]) / denom[good]
    delta = np.clip(delta, -1.0, 1.0)
    return peaks.astype(float) + delta


def rr_ms_from_peaks(t_peaks_samples: np.ndarray) -> np.ndarray:
    """R 峰位置（样本，可含亚采样小数）→ RR 间期（ms）。"""
    p = np.asarray(t_peaks_samples, dtype=float)
    if p.size < 2:
        return np.empty(0, dtype=float)
    return np.diff(p) * (1000.0 / FS)


def rolling_median(x: np.ndarray, w: int = MEDIAN_WIN) -> np.ndarray:
    """边界用边缘值填充的滑动中位数（长度与输入一致）。"""
    x = np.asarray(x, dtype=float)
    if x.size == 0:
        return x
    if x.size < w:
        return np.full(x.size, float(np.median(x)))
    pad = w // 2
    xp = np.pad(x, pad, mode="edge")
    sw = np.lib.stride_tricks.sliding_window_view(xp, w)
    return np.median(sw, axis=1)


def is_ectopic_candidate(rr_ms: np.ndarray) -> np.ndarray:
    """异位搏动候选：本拍显著短于局部中位数 **且** 下一拍显著长于局部中位数。"""
    rr = np.asarray(rr_ms, dtype=float)
    m = np.zeros(rr.size, dtype=bool)
    if rr.size < 3:
        return m
    med = rolling_median(rr)
    short = rr < ECTOPIC_SHORT * med
    nxt = np.roll(rr, -1)
    long_next = nxt > ECTOPIC_LONG * med
    long_next[-1] = False
    return short & long_next


# ==========================================================================
# 时域
# ==========================================================================
def time_domain(nn_ms: np.ndarray) -> dict:
    """HRV 时域指标（nn_ms 已按 :func:`nn_filter` 过滤）。"""
    nn = np.asarray(nn_ms, dtype=float)
    out: dict = {}
    if nn.size < 2:
        return out
    d = np.diff(nn)
    hr = 60000.0 / nn
    out["mean_rr"] = float(np.mean(nn))
    out["median_rr"] = float(np.median(nn))
    out["sdnn"] = float(np.std(nn, ddof=1))
    out["rmssd"] = float(np.sqrt(np.mean(d ** 2)))
    out["sdsd"] = float(np.std(d, ddof=1)) if d.size > 1 else None
    out["nn50"] = int(np.sum(np.abs(d) > 50.0))
    out["pnn50"] = float(100.0 * np.sum(np.abs(d) > 50.0) / d.size)
    out["nn20"] = int(np.sum(np.abs(d) > 20.0))
    out["pnn20"] = float(100.0 * np.sum(np.abs(d) > 20.0) / d.size)
    out["cvnn"] = float(100.0 * np.std(nn, ddof=1) / np.mean(nn))
    out["madnn"] = float(np.median(np.abs(nn - np.median(nn))))
    out["iqrnn"] = float(np.percentile(nn, 75) - np.percentile(nn, 25))
    out["min_rr"] = float(np.min(nn))
    out["max_rr"] = float(np.max(nn))
    out["mean_hr"] = float(np.mean(hr))
    out["min_hr"] = float(np.min(hr))
    out["max_hr"] = float(np.max(hr))
    out["hr_std"] = float(np.std(hr, ddof=1))
    out["hr_range"] = float(np.max(hr) - np.min(hr))
    out["hr_p05"] = float(np.percentile(hr, 5))
    out["hr_p95"] = float(np.percentile(hr, 95))
    h = hrv_triangular_index(nn)
    out["hrv_triangular_index"] = h
    out["tinn"] = tinn(nn)
    return out


def sdann_sdnn_index(nn_ms: np.ndarray, t_sec: np.ndarray, segment_s: float = 300.0) -> dict:
    """SDANN5 / SDNN index：需要每拍的时间戳（t_sec 与 nn 等长，取每段起点）。"""
    nn = np.asarray(nn_ms, dtype=float)
    t = np.asarray(t_sec, dtype=float)
    out: dict = {}
    if nn.size < 10:
        return out
    seg = np.floor(t / segment_s).astype(np.int64)
    means, sds, n = [], [], []
    for s in np.unique(seg):
        v = nn[seg == s]
        if v.size >= 30:
            means.append(float(np.mean(v)))
            sds.append(float(np.std(v, ddof=1)))
            n.append(int(v.size))
    if len(means) >= 2:
        out["sdann"] = float(np.std(means, ddof=1))
        out["sdnn_index"] = float(np.mean(sds))
        out["sdann_n_segments"] = len(means)
        out["sdann_n_beats"] = int(np.sum(n))
    return out


def hrv_triangular_index(nn_ms: np.ndarray, bin_ms: float = HTI_BIN_MS) -> float | None:
    nn = np.asarray(nn_ms, dtype=float)
    if nn.size < 2:
        return None
    bins = np.arange(nn.min(), nn.max() + bin_ms, bin_ms)
    if bins.size < 3:
        return None
    hist, _ = np.histogram(nn, bins=bins)
    peak = hist.max()
    return float(nn.size / peak) if peak > 0 else None


def tinn(nn_ms: np.ndarray, bin_ms: float = HTI_BIN_MS) -> float | None:
    """TINN：RR 直方图的最小二乘三角插值底宽（ms）。"""
    nn = np.asarray(nn_ms, dtype=float)
    if nn.size < 20:
        return None
    bins = np.arange(nn.min(), nn.max() + bin_ms, bin_ms)
    if bins.size < 5:
        return None
    hist, _ = np.histogram(nn, bins=bins)
    hist = hist.astype(float)
    n_bins = hist.size
    x_mode = int(np.argmax(hist))
    if x_mode == 0 or x_mode == n_bins - 1:
        return None
    best = None
    for nleft in range(0, x_mode + 1):
        for mright in range(x_mode, n_bins):
            tri = np.zeros(n_bins)
            if x_mode > nleft:
                tri[nleft:x_mode + 1] = hist[x_mode] * np.arange(x_mode + 1 - nleft) / (x_mode - nleft)
            else:
                tri[x_mode] = hist[x_mode]
            if mright > x_mode:
                tri[x_mode:mright + 1] = hist[x_mode] * np.arange(mright + 1 - x_mode)[::-1] / (mright - x_mode)
            err = float(np.sum((hist - tri) ** 2))
            if best is None or err < best[0]:
                best = (err, nleft, mright)
    if best is None:
        return None
    return float((best[2] - best[1]) * bin_ms)


# ==========================================================================
# 非线性
# ==========================================================================
def poincare(nn_ms: np.ndarray) -> dict:
    nn = np.asarray(nn_ms, dtype=float)
    if nn.size < 3:
        return {}
    x, y = nn[:-1], nn[1:]
    sd1 = float(np.sqrt(0.5) * np.std(x - y, ddof=1))
    sd2 = float(np.sqrt(2 * np.var(x, ddof=1) - 0.5 * np.var(x - y, ddof=1)))
    sd2 = float(np.sqrt(max(sd2 ** 2, 0.0)))
    return {
        "sd1": sd1,
        "sd2": sd2,
        "sd1_sd2": float(sd1 / sd2) if sd2 > 0 else None,
        "poincare_ellipse_area": float(np.pi * sd1 * sd2),
    }


# ==========================================================================
# 事件 / 负荷
# ==========================================================================
def nn_filter(rr_ms: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """返回 ``(mask, local_median)``：250–2500 ms 且偏离 31 拍滑动中位数 ±50% 以内。"""
    rr = np.asarray(rr_ms, dtype=float)
    if rr.size == 0:
        return np.zeros(0, dtype=bool), rr
    med = rolling_median(rr)
    mask = (rr >= NN_MIN_MS) & (rr <= NN_MAX_MS) & (np.abs(rr - med) <= MEDIAN_TOL * med)
    return mask, med


def burden_pct(rr_ms: np.ndarray, mask: np.ndarray) -> float | None:
    """时间加权占比（%）：命中拍占用的时间 / 总时间。"""
    rr = np.asarray(rr_ms, dtype=float)
    if rr.size == 0:
        return None
    total = float(np.sum(rr))
    if total <= 0:
        return None
    return float(100.0 * np.sum(rr[mask]) / total)


def event_metrics(rr_ms: np.ndarray, t_r_sec: np.ndarray) -> dict:
    """心动过速/过缓负荷、停搏、异位搏动候选、不规则（AF 筛查代理）负荷。"""
    rr = np.asarray(rr_ms, dtype=float)
    t = np.asarray(t_r_sec, dtype=float)
    out: dict = {}
    if rr.size == 0:
        return out
    # rr[i] 是 beat i -> i+1 的间期，用起点时间代表
    t0 = t[:-1] if t.size == rr.size + 1 else t[: rr.size]
    hr = 60000.0 / rr
    out["tachycardia_burden_pct"] = burden_pct(rr, hr > TACHY_BPM)
    out["bradycardia_burden_pct"] = burden_pct(rr, hr < BRADY_BPM)
    out["pause_count_gt2s"] = int(np.sum(rr > PAUSE_MS))
    out["pause_count_gt3s"] = int(np.sum(rr > PAUSE_STRICT_MS))
    ect = is_ectopic_candidate(rr)
    out["ectopic_candidate_count"] = int(np.sum(ect))
    out["ectopic_burden_pct"] = burden_pct(rr, ect)
    out["ectopic_per_hour"] = float(np.sum(ect) / (np.sum(rr) / 3_600_000.0))
    # 不规则负荷：30 s 窗
    if rr.size >= IRREG_MIN_BEATS and t0.size == rr.size:
        seg = np.floor(t0 / IRREG_WINDOW_S).astype(np.int64)
        n_win = 0
        irreg = 0
        for s in np.unique(seg):
            v = rr[seg == s]
            if v.size < IRREG_MIN_BEATS:
                continue
            n_win += 1
            d = np.diff(v)
            pnn50 = 100.0 * np.sum(np.abs(d) > 50.0) / d.size if d.size else 0.0
            cv = 100.0 * np.std(v, ddof=1) / np.mean(v) if v.size > 1 else 0.0
            if pnn50 >= IRREG_PNN50 and cv >= IRREG_CV:
                irreg += 1
        out["irregular_burden_pct"] = float(100.0 * irreg / n_win) if n_win else None
        out["irregular_window_count"] = int(irreg)
        out["irregular_window_total"] = int(n_win)
    return out


# ==========================================================================
# 频率域（薄封装：真正实现用 neurokit2，这里只管频带与口径）
# ==========================================================================
FREQ_BANDS = {
    "ulf": (0.0, 0.0033),
    "vlf": (0.0033, 0.04),
    "lf": (0.04, 0.15),
    "hf": (0.15, 0.40),
    "vhf": (0.40, 0.50),
}
INTERPOLATION_RATE_HZ = 4.0
WELCH_NPERSEG_S = 256.0


def normalized_units(lf_power: float | None, hf_power: float | None) -> tuple[float | None, float | None]:
    """Task Force (1996) 口径的归一化单位：``LFnu = LF/(LF+HF)×100``、``HFnu`` 同理。

    **不要**直接用 neurokit2 的 ``HRV_LFn``/``HRV_HFn``：nk2 是 ``LF/TP``，而 TP 含
    ULF+VLF，所以 nk2 的 LFn+HFn 常年显著小于 100%（本数据实测 0.32+0.36=0.68），
    与文献口径不可比。这里按标准口径重算。
    """
    if lf_power is None or hf_power is None:
        return None, None
    s = float(lf_power) + float(hf_power)
    if s <= 0:
        return None, None
    return 100.0 * float(lf_power) / s, 100.0 * float(hf_power) / s


def nk_freq_kwargs() -> dict:
    """传给 ``nk.hrv_frequency`` 的参数。

    两个坑（都在 0.2.13 实测）：
    * 必须显式 ``normalize=False``：默认 ``normalize=True`` 会把 PSD 按最大值归一化，
      频带功率就不再是 ms²（实测会掉到 0.005 ms² 这种量级），LF/HF 单位全废。
    * ``nperseg`` **不能**从 kwargs 传（会被转发给 ``signal_interpolate`` 而报错），
      所以实际 Welch 窗 = scipy 默认 256 点；在 4 Hz 插值下即 **64 s、50% 重叠**。
      这一点写进了 SPEC §3 与报告（与"256 s 窗"的字面差异已如实说明）。
    ``show`` 不放在这里——调用方显式传，避免 ``nk.hrv`` 那种重复关键字。
    """
    return dict(
        ulf=FREQ_BANDS["ulf"], vlf=FREQ_BANDS["vlf"], lf=FREQ_BANDS["lf"],
        hf=FREQ_BANDS["hf"], vhf=FREQ_BANDS["vhf"],
        psd_method="welch", interpolation_rate=INTERPOLATION_RATE_HZ,
        normalize=False,
    )
