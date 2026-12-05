"""在 L2 指标层补的非线性/结构类指标：呼吸率、DFA a1/a2、心率碎裂（HRF）、减速跑（DR）。

设计约束（都来自实测）：
* 呼吸率：``nk.ecg_rsp`` 在 10 min 窗上 2 ms 出结果；夜间 20.9 /min、
  白天 19.4 /min。**但 EDR 依赖 R 峰幅度调制，运动伪影会把幅度调制淹掉**，
  所以只在 artifact_frac 低的窗口输出，并带 ``rsp_usable`` 标记。
* DFA：5 min 窗 14 ms/窗（整条记录 2.5 s）。a1 中位 0.969（记录1）/ 1.386（记录2），
  都在健康参考区间 [0.5, 1.8] 内，**这个指标是可信的**。
* 心率碎裂 HRF（PIP/IALS/PSS/PAS）：按 Costa 2017 Front Physiol 8:255（PMID
  28536533）实现，纯符号统计，5 min 窗亚毫秒级，无参数可调。
* 减速跑 DR2/DR4/DR8：按 Guzik 2012 J Electrocardiol 45:70-6（PMID 21924431）。
* DC/AC：**已写入 L2**（``hrv_5min.dc_ms`` / ``ac_ms``），口径按 Schmidt 1999
  Lancet（PRSA 相位整流信号平均）与 Bauer 2006，实现见 ``dc_hrt.py``。
  注意 DC/AC **与室性早搏无关**——与室早相关的是 HRT（Turbulence Onset/Slope）；
  DC/AC 量的是窦性心律下减速/加速锚点附近的 RR 响应幅度。
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np


# ==========================================================================
# 呼吸率（EDR）
# ==========================================================================

def resp_rate(adc: np.ndarray, valid: np.ndarray, fs: int = 125,
              lo_bpm: float = 6.0, hi_bpm: float = 40.0) -> dict | None:
    """从单导 ECG 推呼吸率（ECG-derived respiration）。

    原理：呼吸改变胸廓阻抗与心电轴，使 R 峰幅度被呼吸调制。``nk.ecg_rsp``
    用 R 峰幅度序列做插值得到呼吸波形。

    **用频谱法而非峰计数法**：实测同一段 4 h 睡眠数据，峰计数给 21.2 bpm、
    频谱给 16.0 bpm、整段主导频率 18.0 bpm。峰计数会被呼吸波形上的高频
    噪声骗出多余的峰，频谱法在 4 h 上的主导频率（前 5 个频率全在 16–18.5
    bpm）明显更干净。所以这里取 Welch 带内峰频。

    :returns: ``{"rsp_bpm", "rsp_sd_bpm", "rsp_cycle_s", "n_breath"}``；
              数据不足或失败返回 ``None``。
    """
    import neurokit2 as nk

    a = np.asarray(adc, dtype=float)
    v = np.asarray(valid, dtype=bool)
    if a.size < fs * 60:            # 至少 1 分钟
        return None
    if not v.all():
        idx = np.arange(a.size)
        a = a.copy()
        a[~v] = np.interp(idx[~v], idx[v], a[v])

    try:
        rsp = np.asarray(nk.ecg_rsp(a, sampling_rate=fs), dtype=float)
    except Exception:
        return None
    if rsp.size < fs * 60 or not np.isfinite(rsp).all():
        return None

    # ---- 主估计：Welch 频谱带内峰频 ----
    from scipy.signal import welch
    seg = rsp - rsp.mean()
    nper = int(min(fs * 120, seg.size))
    f, P = welch(seg, fs=fs, nperseg=nper)
    f_lo, f_hi = lo_bpm / 60.0, hi_bpm / 60.0
    band = (f >= f_lo) & (f <= f_hi)
    if band.sum() < 3:
        return None
    fb, Pb = f[band], P[band]
    bpm = float(fb[np.argmax(Pb)] * 60.0)

    # ---- 辅助：带内总功率占比，作为可信度指标 ----
    total = P[(f > 0)].sum()
    band_frac = float(Pb.sum() / total) if total > 0 else 0.0

    # ---- 呼吸周期变异性：用子窗峰频的离散度代理 ----
    sub = fs * 60
    ests = []
    for i in range(0, rsp.size - sub + 1, sub):
        s = rsp[i:i + sub] - rsp[i:i + sub].mean()
        fs_, Ps = welch(s, fs=fs, nperseg=min(fs * 60, s.size))
        bm = (fs_ >= f_lo) & (fs_ <= f_hi)
        if bm.sum() >= 3:
            ests.append(fs_[bm][np.argmax(Ps[bm])] * 60.0)
    sd = float(np.std(ests)) if len(ests) >= 2 else None

    return {
        "rsp_bpm": bpm,
        "rsp_sd_bpm": sd,
        "rsp_cycle_s": float(60.0 / bpm) if bpm > 0 else None,
        "n_breath": None,                 # 频谱法不产生"呼吸峰"计数
        "rsp_band_frac": band_frac,
    }


# ==========================================================================
# DFA alpha1 / alpha2
# ==========================================================================

def _dfa_alpha(y: np.ndarray, scales) -> float | None:
    """对累积离差序列 y 在给定尺度上做双对数斜率拟合。"""
    F, S = [], []
    n = y.size
    for s in scales:
        nseg = n // s
        if s < 4 or nseg < 2:
            continue
        x = np.arange(s)
        resid = np.empty(nseg)
        for i in range(nseg):
            seg = y[i * s:(i + 1) * s]
            coef = np.polyfit(x, seg, 1)
            resid[i] = np.mean((seg - np.polyval(coef, x)) ** 2)
        f = np.sqrt(np.mean(resid))
        if f > 0:
            F.append(f)
            S.append(s)
    if len(F) < 3:
        return None
    return float(np.polyfit(np.log(S), np.log(F), 1)[0])


def dfa(nn_ms: np.ndarray) -> dict:
    """DFA α1（短程 4–16 拍）与 α2（长程 16–64 拍）。

    健康成人静息 α1 ≈ 1.0 ± 0.2；α1 明显 <1（如 <0.75）提示自主神经
    "僵化"，是比单纯低 HRV 更特异的信号。但**短窗（<5 min）不稳定**，
    官方建议 DFA 至少用 5 min、最好 10 min 的 NN 序列。

    :returns: ``{"dfa_a1": ..., "dfa_a2": ...}``；不足 100 拍返回 ``None`` 值。
    """
    rr = np.asarray(nn_ms, dtype=float)
    rr = rr[np.isfinite(rr)]
    if rr.size < 100:
        return {"dfa_a1": None, "dfa_a2": None}
    y = np.cumsum(rr - rr.mean())
    return {
        "dfa_a1": _dfa_alpha(y, range(4, 17)),
        "dfa_a2": _dfa_alpha(y, range(16, 65, 4)),
    }


# ==========================================================================
# 心率碎裂（HRF：PIP / IALS / PSS / PAS）
# ==========================================================================

def _run_lengths(mask: np.ndarray) -> np.ndarray:
    """布尔数组里所有**极大** True 段的长度（按出现顺序）。"""
    m = np.asarray(mask, dtype=bool)
    if m.size == 0:
        return np.empty(0, dtype=np.int64)
    edges = np.diff(np.concatenate(([0], m.astype(np.int8), [0])))
    starts = np.flatnonzero(edges == 1)
    ends = np.flatnonzero(edges == -1)
    return (ends - starts).astype(np.int64)


def heart_rate_fragmentation(nn_ms: np.ndarray) -> dict:
    """心率碎裂四指标（Costa MD et al., Front Physiol 2017;8:255，PMID 28536533）。

    输入是**已筛选的 NN 间期（ms）**。核心是把 ΔNN 的正负号当作符号序列，
    统计心率加速度改号的频度——碎裂＝自主神经/窦房结调控"不平滑"。

    定义（α_i = +1 加速 / −1 减速，``ΔNN_i = NN_{i+1} − NN_i``）：

    * **PIP**（% of inflection points）``= 100 × #{i: α_{i-1} ≠ α_i} / (n_α − 1)``，
      即 ΔNN 序列的变号率。
    * 把 α 按同号切成极大连续段，长度 ``L_j``（段数 ``N_s``，总间期数
      ``T = Σ L_j = n_α``）。
    * **IALS**（inverse of the average length of the acceleration/deceleration
      segments）``= 1 / mean_j(L_j) = N_s / T``，单位 1/拍。
    * **PSS**（% of short segments）``= 100 × Σ_{L_j < 3} L_j / T``，即"短段
      （<3 拍）里包含的间期占比"——等价于长度 ≥3 段的补集。
    * **PAS**（% of alternation segments）``= 100 ×（落在交替段里的间期数）/ T``；
      交替段 = α 逐拍变号的极大连续段、且长度 ≥4 个 ΔNN（Costa 原文的 ABAB
      模式）。PAS 只刻画碎裂的一个子型，可以很碎裂但 PAS 很小。

    口径说明（重要，与任务描述里的写法不同）：

    * IALS 按**原文**取 ``1/平均段长``（= N_s/T），**不是** ``mean_j(1/L_j)``。
      依据：原文 "the inverse of the average length of the acceleration/deceleration
      segments"，且 Costa 2021（Front Pediatr 9:662101）胎儿版给了算例
      ``IALS = [ΣL_j/N_s]^{-1}``；健康成人 24 h 中位 0.52 也只有在 1/mean(L)
      口径下才成立。``mean_j(1/L_j)`` 对短段过度加权（同一静息窗：原文口径
      0.598 vs 替代口径 0.772；打乱序列 0.667 vs 0.79），会把尺度整体抬上去。
    * ``ΔNN_i == 0`` 的索引按任务要求剔除不计（既不加速也不减速）。125 Hz +
      抛物线插值（见 ``metrics.refine_peaks``）后精确 0 几乎不出现；PhysioNet
      参考实现 HRF.awk 把零当"软拐点"计入，本实现不用该口径，差异在数据上
      可忽略（实测零占比见 .tmp/check_hrf.py 输出）。
    * 非有限值先剔除（与 :func:`dfa` 同风格）；入参应是连续的 NN 段，
      中间被挖掉的伪影拍不要在调用方拼接后再传进来。

    **PIP 与 IALS 在本实现下近乎同一量**（``PIP = 100×(N_s−1)/(T−1)``、
    ``IALS = N_s/T``，故 ``PIP ≈ 100·IALS``，5 min 窗实测差 <0.4 个百分点）。
    这不是 bug：两者都由"段长分布的调和均值"决定，做回归时**不要同时放**
    这两个自变量。详见 .tmp/check_hrf.py 的输出。

    :returns: ``{"pip", "ials", "pss", "pas"}``；不足 30 拍返回全 ``None``。
    """
    nn = np.asarray(nn_ms, dtype=float)
    nn = nn[np.isfinite(nn)]
    if nn.size < 30:
        return {"pip": None, "ials": None, "pss": None, "pas": None}

    d = np.diff(nn)
    alpha = np.sign(d[d != 0.0])
    n_alpha = int(alpha.size)
    if n_alpha < 4:
        return {"pip": None, "ials": None, "pss": None, "pas": None}

    # ---- PIP：变号率 ----
    changes = alpha[1:] != alpha[:-1]
    pip = 100.0 * float(changes.sum()) / (n_alpha - 1)

    # ---- 加速/减速段（同号极大连续段，按变号点切开）----
    cut = np.flatnonzero(changes) + 1
    bounds = np.concatenate(([0], cut, [n_alpha]))
    L = np.diff(bounds).astype(np.int64)
    T = int(L.sum())
    N_s = int(L.size)

    # ---- IALS = 1 / 平均段长 ----
    ials = float(N_s) / float(T)

    # ---- PSS：短段（<3 拍）间期占比 ----
    pss = 100.0 * float(L[L < 3].sum()) / float(T)

    # ---- PAS：交替段（逐拍变号的极大段，长度 ≥4 个 ΔNN）----
    alt_n = 0
    if changes.size:
        for r in _run_lengths(changes):
            if r >= 3:                 # r 个变号 ⇔ r+1 个 ΔNN，要求 ≥4 个
                alt_n += int(r) + 1
    pas = 100.0 * float(alt_n) / float(T)

    return {"pip": pip, "ials": ials, "pss": pss, "pas": pas}


# ==========================================================================
# 减速跑（DR2 / DR4 / DR8）
# ==========================================================================

def decel_runs(nn_ms: np.ndarray, ks=(2, 4, 8)) -> dict:
    """减速跑计数（Guzik P et al., J Electrocardiol 2012;45:70-6，PMID 21924431）。

    减速跑（deceleration run, DR）= 连续 ``ΔNN < 0`` 的**极大**段；DR-k 记该段
    长度 ≥ k 的段数。Guzik 原文按"长度恰为 n 的跑占全部窦性搏动的百分比"
    （DR1…DR10）报告，此处按任务口径给**累计段数**（长度 ≥k），单调保证
    ``DR2 ≥ DR4 ≥ DR8``，适合做趋势/分位而非跨文直接比数值。

    ``ΔNN == 0``（心率无变化）会**打断**减速跑，与 Guzik 的"neutral run"处理
    一致。

    :param ks: 要输出的 k 值元组；键名为 ``dr{k}``。
    :returns: ``{"dr2": int, ...}``；不足 30 拍返回相应键全 ``None``。
    """
    keys = [f"dr{int(k)}" for k in ks]
    nn = np.asarray(nn_ms, dtype=float)
    nn = nn[np.isfinite(nn)]
    if nn.size < 30:
        return {k: None for k in keys}
    dec = np.diff(nn) < 0.0
    runs = _run_lengths(dec)
    return {f"dr{int(k)}": int(np.sum(runs >= int(k))) for k in ks}
