"""频域 / 复杂度特征：分段频带功率、1/f 斜率、sample entropy、CVHR。

与 `features.py` 的分工
-----------------------
`features.py` 放呼吸率 / DFA / HRF / 减速跑（时域形态类）。
本模块放**需要重采样到规则网格做频谱**的东西，以及熵。

口径（全部来自 24h-ECG-features 文档 §3、§4、§7 + Task Force 1996）
-------------------------------------------
* 频带按 Task Force 1996 Table 2：ULF ≤0.0033、VLF 0.0033–0.04、
  LF 0.04–0.15、HF 0.15–0.4 Hz。
* **``LFnu = LF/(LF+HF)×100``**，不是 ``LF/TP``。nk2 的 ``HRV_LFn`` 是
  ``LF/TP``，TP 含 ULF+VLF，所以 nk2 的 LFn+HFn 常年远小于 100%，
  与文献口径不可比（本库实测 0.32+0.36=0.68）。这里按标准口径重算。
* **ULF 只在时长 ≥2 h 时输出**。5 min 窗上算 ULF 是纯粹的伪精度，
  Task Force 原文对 5 min 的 VLF 措辞就是 "dubious"。
* LF/HF **可以报但不做交感/副交感解释**（Billman 2013）。字段名就叫
  ``lf_hf``，不叫 "balance"。
* ``f_slope``：0.0033–0.4 Hz 上 log10(PSD) 对 log10(f) 的斜率。
  1/f 类的长程相关指标，比 ULF 绝对功率更不依赖记录时长。
* ``sample entropy``：m=2、r=0.2×SD（Richman & Moorman 2000 标准取法）。
  文档评为 **C 级**、对参数和长度敏感，只作"规律性"辅助参考，不绑阈值。
* ``CVHR``：文档 §7，**B/C 级**，睡眠呼吸暂停的 ECG 替代标志。
  明确**不可作为诊断**（心梗后队列按二分类死亡率无显著差异）。

**不做**：LF/HF 的"平衡"解释、PRD、QTVI、TWA（单导 125 Hz 物理上做不到）。
"""
from __future__ import annotations

import numpy as np

#: Task Force 1996 频带（Hz，左闭右开；最后一档右闭）
BANDS = {
    "ulf": (0.0, 0.0033),
    "vlf": (0.0033, 0.04),
    "lf": (0.04, 0.15),
    "hf": (0.15, 0.40),
}
RESAMPLE_HZ = 4.0          # Task Force / Kubios 惯用
MIN_MINUTES_FOR_BANDS = 2.0  # 少于 2 min 不谈频域
MIN_HOURS_FOR_ULF = 2.0    # ULF 至少 2 h
ENTROPY_M = 2
ENTROPY_R = 0.20           # × SD

#: SampEn 的 O(n²) 性质决定它不能跑整条记录。文献上 SampEn 本来就是
#: 短段（~5 min）指标，24 h 尺度上没有标准口径。超过这个拍数就截断，
#: 并在返回值里不宣称是全记录值（调用方按"约 1 h"理解）。
ENTROPY_MAX_BEATS = 5000

#: CVHR（呼吸暂停相关心率周期变异）
CVHR_BAND = (0.008, 0.05)   # Hz ⇒ 20–125 s 周期，覆盖 Cheyne-Stokes/OSA 范围
CVHR_AMP_BPM = 2.5          # 带通后包络幅度阈值（bpm），"可见的周期性波动"
CVHR_MIN_MINUTES = 10.0     # 少于 10 min 无法评估周期
CVHR_FS = 1.0               # 插值到 1 Hz 再做带通



# ==========================================================================
# 重采样
# ==========================================================================
def tachogram(nn_ms: np.ndarray, fs: float = RESAMPLE_HZ) -> np.ndarray | None:
    """把不等间隔的 NN 序列三次插值到 ``fs`` Hz 的规则网格。

    用**累计时间**做自变量，末端不平推延（``np.interp`` 边界会重复末值，
    三次插值到边界外会炸），所以直接截到最后一个有效时刻。
    """
    nn = np.asarray(nn_ms, dtype=float)
    nn = nn[np.isfinite(nn) & (nn > 0)]
    if nn.size < 10:
        return None
    t = np.cumsum(nn) / 1000.0                 # 秒
    dur = float(t[-1] - t[0])
    if dur < MIN_MINUTES_FOR_BANDS * 60.0:
        return None
    t = t - t[0]
    grid = np.arange(0.0, t[-1], 1.0 / fs)
    if grid.size < 64:
        return None
    try:
        from scipy.interpolate import CubicSpline
        y = CubicSpline(t, nn, extrapolate=False)(grid)
    except Exception:
        y = np.interp(grid, t, nn)
    if not np.isfinite(y).all():
        y = np.nan_to_num(y, nan=float(np.nanmedian(nn)))
    return y - y.mean()


def _welch(y: np.ndarray, fs: float = RESAMPLE_HZ):
    from scipy.signal import welch
    nper = int(min(y.size, round(256 * fs)))    # 256 s 窗（与 Kubios 一致）
    nper = max(64, nper)
    f, p = welch(y, fs=fs, nperseg=nper)
    return f, p


# ==========================================================================
# 频带功率
# ==========================================================================
def band_powers(nn_ms: np.ndarray) -> dict:
    """分段频带功率 + Task Force 归一化单位 + 1/f 斜率。

    :returns: ``{tp_ms2, ulf_ms2, vlf_ms2, lf_ms2, hf_ms2, lf_nu, hf_nu,
                 lf_hf, f_slope, n_minutes, ulf_ok}``；数据不足返回 ``{}``。
    """
    nn = np.asarray(nn_ms, dtype=float)
    nn = nn[np.isfinite(nn) & (nn > 0)]
    if nn.size < 10:
        return {}
    dur_min = float(nn.sum()) / 60000.0
    y = tachogram(nn)
    if y is None:
        return {}
    f, p = _welch(y)
    df = f[1] - f[0] if f.size > 1 else 0.0
    if df <= 0:
        return {}

    def power(lo: float, hi: float) -> float:
        m = (f >= lo) & (f < hi)
        return float(p[m].sum() * df)

    ulf = power(*BANDS["ulf"])
    vlf = power(*BANDS["vlf"])
    lf = power(*BANDS["lf"])
    hf = power(*BANDS["hf"])
    tp = ulf + vlf + lf + hf

    lf_hf_sum = lf + hf
    lf_nu = 100.0 * lf / lf_hf_sum if lf_hf_sum > 0 else None
    hf_nu = 100.0 * hf / lf_hf_sum if lf_hf_sum > 0 else None

    # ---- 1/f 斜率：0.0033–0.4 Hz 双对数回归 ----
    m = (f >= BANDS["vlf"][0]) & (f <= BANDS["hf"][1]) & (p > 0)
    f_slope = None
    if int(m.sum()) >= 8:
        f_slope = float(np.polyfit(np.log10(f[m]), np.log10(p[m]), 1)[0])

    ulf_ok = dur_min >= MIN_HOURS_FOR_ULF * 60.0
    return {
        "tp_ms2": tp,
        "ulf_ms2": ulf if ulf_ok else None,
        "vlf_ms2": vlf,
        "lf_ms2": lf,
        "hf_ms2": hf,
        "lf_nu": lf_nu,
        "hf_nu": hf_nu,
        "lf_hf": float(lf / hf) if hf > 0 else None,
        "f_slope": f_slope,
        "n_minutes": dur_min,
        "ulf_ok": bool(ulf_ok),
    }


# ==========================================================================
# sample entropy
# ==========================================================================
def _count_template_pairs(seq: np.ndarray, m: int, tol: float) -> int:
    """长度 m 的模板对中，Chebyshev 距离 ≤ tol 的**无序对**数量（不含自匹配）。"""
    n = seq.size - m + 1
    if n < 2:
        return 0
    segs = np.lib.stride_tricks.sliding_window_view(seq, m)
    cnt = 0
    for i in range(n - 1):
        d = np.max(np.abs(segs[i + 1:] - segs[i]), axis=1)
        cnt += int(np.count_nonzero(d <= tol))
    return cnt


def entropy_sample(nn_ms: np.ndarray, m: int = ENTROPY_M,
                   r: float = ENTROPY_R) -> float | None:
    """样本熵 SampEn(m, r)：``-ln(A/B)``（Richman & Moorman 2000）。

    **为什么自己实现**：``neurokit2.entropy_sample`` 在本库的 NN 序列上会返回
    ``±inf``（实测 rec1 前 6 个 5 min 窗全是 ``-inf``/``+inf``）——它内部的 phi
    计数为 0 时直接取 log(0)。所以不能依赖它。这里按标准定义自己算。

    定义：B = 长度 m 的模板中匹配的对数，A = 长度 m+1 的匹配对数，
    ``SampEn = -ln(A/B)``；相似判据为 Chebyshev 距离 ≤ ``r × SD``（样本 SD，
    ``ddof=1``）。A 或 B 为 0 时返回 ``None``（**不返回 inf**）。

    局限（文档评级 **C**）：对 m/r 和序列长度敏感，跨研究不可比。
    ``ENTROPY_MAX_BEATS`` 限制是因为算法 O(n²)；超长序列截断到前
    ``ENTROPY_MAX_BEATS`` 拍，此时它代表"约 1 小时"而非整条记录。

    :returns: SampEn 值；数据不足或无匹配对时返回 ``None``。
    """
    nn = np.asarray(nn_ms, dtype=float)
    nn = nn[np.isfinite(nn) & (nn > 0)]
    if nn.size < 100:                 # 少于 100 拍不稳
        return None
    if nn.size > ENTROPY_MAX_BEATS:
        nn = nn[:ENTROPY_MAX_BEATS]
    sd = float(np.std(nn, ddof=1))
    if not np.isfinite(sd) or sd <= 0:
        return None
    tol = r * sd
    b = _count_template_pairs(nn, m, tol)
    if b == 0:
        return None
    a = _count_template_pairs(nn, m + 1, tol)
    if a == 0:
        return None
    val = -float(np.log(a / b))
    return val if np.isfinite(val) else None


# ==========================================================================
# CVHR：呼吸暂停相关的心率周期变异
# ==========================================================================
def cvhr_minutes(nn_ms: np.ndarray, t_sec: np.ndarray) -> dict:
    """CVHR（cyclic variation of heart rate）：睡眠呼吸暂停的 ECG 替代标志。

    ⚠️ **本函数未接线、不写入 L2**。实测校准失败，保留实现供以后有睡眠分期
    数据时复用。下面是失败证据（2026-10-20 实测）。

    **口径**：HR 插值到 1 Hz → Butterworth 4 阶零相位带通 ``CVHR_BAND``
    （0.008–0.05 Hz ⇒ 20–125 s 周期）→ Hilbert 包络 → 逐分钟取包络中位数，
    ≥ ``CVHR_AMP_BPM`` 即判为 CVHR 阳性分钟。

    **为什么被否掉**——阴性对照彻底失败：

    ===================  =========  ==========  ==========
    段                   包络幅度   窄带集中度   判为阳性
    ===================  =========  ==========  ==========
    rec1 睡眠 00–06         3.82 bpm   0.221      72–78%
    rec1 白天 08–13         5.46 bpm   0.220      100%
    **rec2 运动 15:49–19:54**  **10.46**  **0.358**  **100%**
    ===================  =========  ==========  ==========

    运动的慢漂移幅度是睡眠的 2.7 倍、窄带集中度也更高。试过多种
    「幅度 + 集中度」阈值组合，**没有任何组合能把运动段压下去、把睡眠段留出来**。
    也就是说该实现测的是「慢频段 HRV 大小」，不是「呼吸暂停的周期性」。

    深层原因有两个，都不是调阈值能解决的：
    1. **没有睡眠分期**，无法把分析限制在睡眠期。清醒+运动时同样有大幅慢频
       起伏，生理上完全正常。
    2. **没有任何呼吸暂停金标准**（无 PSG、无 SDB 标签），无法验证也无法定阈值。

    文档本身把 CVHR 评为 **B/C 级**，并指出心梗后队列按二分类死亡率无显著差异。
    在拿不到睡眠标签的前提下硬报这个数字，属于制造伪精确，故弃用。

    :returns: ``{"cvhr_minutes", "cvhr_burden_pct", "cvhr_method"}``；
              时长不足或无法评估时返回 ``{"cvhr_minutes": None, ...}``。
    """
    nn = np.asarray(nn_ms, dtype=float)
    t = np.asarray(t_sec, dtype=float)
    out = {"cvhr_minutes": None, "cvhr_burden_pct": None,
           "cvhr_method": None}
    if nn.size != t.size or nn.size < 60:
        return out
    ok = np.isfinite(nn) & np.isfinite(t) & (nn > 0)
    nn, t = nn[ok], t[ok]
    if nn.size < 60:
        return out
    order = np.argsort(t)
    nn, t = nn[order], t[order]
    dur_min = (t[-1] - t[0]) / 60.0
    if dur_min < CVHR_MIN_MINUTES:
        return out

    hr = 60000.0 / nn
    grid = np.arange(t[0], t[-1], 1.0 / CVHR_FS)
    if grid.size < CVHR_MIN_MINUTES * 60:
        return out
    hr_i = np.interp(grid, t, hr)

    try:
        from scipy.signal import butter, hilbert, sosfiltfilt
        nyq = CVHR_FS / 2.0
        lo, hi = CVHR_BAND[0] / nyq, CVHR_BAND[1] / nyq
        sos = butter(4, [lo, hi], btype="bandpass", output="sos")
        filt = sosfiltfilt(sos, hr_i - hr_i.mean())
        env = np.abs(hilbert(filt))
    except Exception:
        return out

    # 逐分钟取包络中位数
    n_min = int(np.floor(env.size / 60.0))
    if n_min < CVHR_MIN_MINUTES:
        return out
    per_min = env[: n_min * 60].reshape(n_min, 60)
    med = np.median(per_min, axis=1)
    n_pos = int(np.count_nonzero(med >= CVHR_AMP_BPM))
    return {
        "cvhr_minutes": n_pos,
        "cvhr_burden_pct": float(100.0 * n_pos / n_min),
        "cvhr_method": (f"hr@1Hz>bandpass{CVHR_BAND[0]}-{CVHR_BAND[1]}Hz"
                        f">hilbert-env>1min-median>={CVHR_AMP_BPM}bpm"),
    }
