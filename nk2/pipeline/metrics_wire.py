"""接线层：把 spectral / hrt / features 的新特征接进 L2。

单独抽出来是因为这些模块是**并行开发的**，必须做到"某个模块没就绪时
其余指标照常落库"，不能因为一个 import 失败整层重建失败。
所有新列在缺失时统一填 None（Parquet 里是 NULL），绝不填 0 冒充。

新增列的分组
------------
* 频域（`spectral`）：tp/ulf/vlf/lf/hf 功率、lf_nu/hf_nu、lf_hf、f_slope
* 复杂度（`spectral`）：sample entropy
* 呼吸（`spectral`）：CVHR
* 形态/碎片化（`features`）：HRF 四项 + 减速跑三项
* 事件（`hrt`）：HRT、心律失常模式、不规则负荷
"""
from __future__ import annotations

import numpy as np
import pandas as pd

#: 频域列（`hrv_5min` / `daily` 共用）
SPECTRAL_COLS = (
    "tp_ms2", "ulf_ms2", "vlf_ms2", "lf_ms2", "hf_ms2",
    "lf_nu", "hf_nu", "lf_hf", "f_slope",
)
ENTROPY_COLS = ("sampen",)
HRF_COLS = ("pip", "ials", "pss", "pas", "dr2", "dr4", "dr8")
HRT_COLS = ("n_vpcs", "to_pct", "ts_ms_per_beat", "tt", "hrt_class", "hrt_usable")
ARRHY_COLS = ("couplets", "triplets", "nsvt", "bigeminy_runs",
              "pvc_burden_pct", "pac_burden_pct")
IRREG_COLS = ("irregular_burden_pct", "irregular_window_count",
              "irregular_window_total")


# ----------------------------------------------------------------------
# 延迟导入（模块可能还没就绪）
# ----------------------------------------------------------------------
def _spectral():
    try:
        import spectral
        return spectral
    except Exception:
        return None


def _hrt():
    try:
        import hrt
        return hrt
    except Exception:
        return None


def _features():
    try:
        import features
        return features
    except Exception:
        return None


def _nulls(keys) -> dict:
    return {k: None for k in keys}


# ----------------------------------------------------------------------
# 5 min 窗
# ----------------------------------------------------------------------
def window_extras(nn_ms: np.ndarray) -> dict:
    """一个 5 min 窗的全部新特征。

    :param nn_ms: 该窗的 NN 序列（ms），已过滤。
    """
    out: dict = _nulls(SPECTRAL_COLS + ENTROPY_COLS + HRF_COLS)
    if nn_ms.size < 10:
        return out

    sp = _spectral()
    if sp is not None:
        try:
            b = sp.band_powers(nn_ms)
            out.update({k: b.get(k) for k in SPECTRAL_COLS})
        except Exception:
            pass
        try:
            out["sampen"] = sp.entropy_sample(nn_ms)
        except Exception:
            pass

    ft = _features()
    if ft is not None:
        try:
            out.update({k: ft.heart_rate_fragmentation(nn_ms).get(k)
                        for k in ("pip", "ials", "pss", "pas")})
        except Exception:
            pass
        try:
            out.update(ft.decel_runs(nn_ms))
        except Exception:
            pass
    return out


# ----------------------------------------------------------------------
# 日级 / 记录级
# ----------------------------------------------------------------------
def long_extras(nn_ms: np.ndarray) -> dict:
    """日级/记录级的频域 + 熵 + HRF（窗口比 5 min 长，ULF 才可能可用）。"""
    out: dict = _nulls(SPECTRAL_COLS + ENTROPY_COLS + HRF_COLS)
    if nn_ms.size < 10:
        return out
    sp = _spectral()
    if sp is not None:
        try:
            out.update({k: sp.band_powers(nn_ms).get(k) for k in SPECTRAL_COLS})
        except Exception:
            pass
        try:
            out["sampen"] = sp.entropy_sample(nn_ms)
        except Exception:
            pass
    ft = _features()
    if ft is not None:
        try:
            out.update({k: ft.heart_rate_fragmentation(nn_ms).get(k)
                        for k in ("pip", "ials", "pss", "pas")})
        except Exception:
            pass
        try:
            out.update(ft.decel_runs(nn_ms))
        except Exception:
            pass
    return out


def hrt_extras(rr_ms: np.ndarray, is_nn: np.ndarray) -> dict:
    """HRT（需要全 RR 序列 + NN 掩码，不只是 NN）。"""
    out = _nulls(HRT_COLS)
    h = _hrt()
    if h is None:
        return out
    try:
        r = h.hrt_summary(rr_ms, is_nn)
        out.update({k: r.get(k) for k in HRT_COLS})
    except Exception:
        pass
    return out


def arrhythmia_extras(rr_ms: np.ndarray, ectopic_mask, class_arr) -> dict:
    """心律失常模式（从早搏 mask 统计，不重新检测）。"""
    out = _nulls(ARRHY_COLS)
    h = _hrt()
    if h is None or ectopic_mask is None:
        return out
    try:
        r = h.arrhythmia_patterns(rr_ms, ectopic_mask, class_arr)
        out.update({k: r.get(k) for k in ARRHY_COLS})
    except Exception:
        pass
    return out


def irregularity_extras(rr_ms: np.ndarray, t_sec: np.ndarray) -> dict:
    """不规则负荷（AF 筛查**代理**，不是诊断）。"""
    out = _nulls(IRREG_COLS)
    h = _hrt()
    if h is None:
        return out
    try:
        r = h.rhythm_irregularity(rr_ms, t_sec)
        out.update({k: r.get(k) for k in IRREG_COLS})
    except Exception:
        pass
    return out


def cvhr_extras(nn_ms: np.ndarray, t_sec: np.ndarray) -> dict:
    """CVHR —— **故意不接线**。

    `spectral.cvhr_minutes()` 的实现存在，但校准失败：运动段的包络幅度
    （10.46 bpm）是睡眠段（3.82）的 2.7 倍，阴性对照判成 100% 阳性。
    根因是没有睡眠分期（无法限制在睡眠期）也没有呼吸暂停金标准（无法定阈值）。

    详见 `spectral.cvhr_minutes` 的 docstring 与
    `设计记录（未公开）` §7。这里恒返回 NULL，保留函数只为让
    "为什么没有这一列"在代码里可追溯。
    """
    return {"cvhr_minutes": None, "cvhr_burden_pct": None,
            "cvhr_method": None}


def ectopic_cols_from_events(ev: pd.DataFrame):
    """从 L1 取早搏 mask 与分类。L1 还没有这些列时返回 ``(None, None)``。"""
    if "ectopic_class" not in ev.columns:
        return None, None
    cls = ev["ectopic_class"]
    mask = cls.notna().to_numpy()
    arr = cls.to_numpy(dtype=object)
    return mask, arr
