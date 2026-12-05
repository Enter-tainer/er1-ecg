"""L2 ``daily`` 表：按**本地日历日**聚合，跨记录拼接。

为什么必须有这张表
------------------
连续佩戴时**一天会跨多条记录**。实测本库：

    2026-10-18  R20261017222040  00:00:00 – 13:18:36  (46,237 RR)
                R20261018132306  13:23:06 – 21:54:49  (55,720 RR)
                中间有 271 s 真空档

``record_summary`` 是按记录切的，所以这一天被劈成两半，"昼夜节律""HR dip"
这类**必须要整天**的指标在 record 粒度上根本算不出来。国际上 24 h Holter
的参考值也是按"天"给的（Task Force 1996、Umetani 1998），不是按"记录"。

口径要点
--------
* **day 的定义**：本地时区（Asia/Shanghai）的 00:00–24:00。SQL 里用显式
  ``timezone('Asia/Shanghai', ts)`` 取日期，不依赖 session 时区。
* **日级指标在当天的完整 NN 序列上重算**，不是拿 ``hrv_5min`` 求平均。
  后者会低估 SDNN（丢掉低频成分）、把 DC/AC 的 PRSA 锚点稀释。
* **缺口要如实记录**：``gap_max_s`` / ``n_gap_gt60s`` / ``coverage_pct``。
  跨记录边界天然有缺口，看板要能画成断线而不是插值。
* **昼夜用固定时钟窗**（夜 00–06、日 08–20）——本设备**没有睡眠分期**，
  这是代理口径，字段名和 SPEC 都写明 ``*_clock``。不假装是睡眠分期结果。
* 记录不足 18 个小时的日仍写基础列，但昼夜/余弦列留 NULL 并置
  ``circadian_ok=False``，避免拿半天数据编节律。

用法::

    uv run python -X utf8 -u nk2/pipeline/build_daily.py            # 全量重建
    uv run python -X utf8 -u nk2/pipeline/build_daily.py --day 2026-10-18
"""
from __future__ import annotations

import argparse
import sys
from datetime import datetime, timezone
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import duckdb
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dc_hrt import PRSA_L, ac_from_curve, dc_from_curve, prsa  # noqa: E402
from features import dfa  # noqa: E402
from metrics import (hrv_triangular_index, poincare, time_domain,  # noqa: E402
                     tinn)
import metrics_wire as MW  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
EVENTS = ROOT / "data" / "events"
OUT = ROOT / "data" / "metrics" / "daily"

FORMULA_VERSION = "daily-2026.10e"
TZ = "Asia/Shanghai"

#: 昼夜代理口径：本设备无睡眠分期，只能用固定时钟窗
NIGHT_H = (0, 6)      # [00:00, 06:00)
DAY_H = (8, 20)       # [08:00, 20:00)
MIN_HOURS_CIRCADIAN = 18.0   # 少于这么多小时不算昼夜节律
MIN_HOURS_DIP = 4.0          # 夜/日窗各自至少这么多小时
DIP_NORMAL_PCT = 10.0        # HR dip <10% 为"非杓型"（Ben-Dov 2007）

#: HR dip 的可靠性判据：日窗内 HR>100 bpm 的拍子占比超过这个值，说明"日间
#: 心率"不是静息清醒基线（有长时间高心率负荷），此时 dip 无生理意义。
#: 实测：10-18（含 4 h 高心率段）51.8% ⇒ dip 47.7%（荒谬）；10-19 9.6% ⇒ 20.5%；
#: 10-20 13.3% ⇒ 26.4%。阈值 25% 把两者分得很开（51.8 vs 9.6/13.3）。
DIP_MAX_DAY_HR_GT100_PCT = 25.0

#: 静息窗判据（HRV 只在静息窗里有可比性）。
#: 依据：本库 RMSSD 与 mean_hr 的 Spearman ρ = −0.938，不加这道门，
#: HRV 曲线画出来就是活动量曲线的镜像。三个条件：
#:   usable（信号质量）/ mean_hr ≤ 门 / n_nn ≥ 100（够统计量）
#: **注意**：这与"夜间"无关——白天只要静息也进窗，所以 HRV 全天都能看。
REST_MIN_NN = 100

#: 静息门**自适应**（用户选定：个人 P25 + 12）。
#:
#: 为什么不能用固定 100 bpm：本人 1min HR 分布 P25=54.1 / P50=65.9 / P75=76.9，
#: 固定 100 等于把 90–100 bpm 的**轻度活动**也算成静息。实测影响很大：
#:   固定 100 → rest_rmssd 77–81 ms；P25+12≈66 → 98–112 ms。
#: 研究者一致认为 HRV 必须按其自身静息档位来读（Umetani 1998 年龄/性别分层；
#: Monfredi 2014 心率–HRV 反比关系），固定阈值会把人的差异抹平。
#:
#: **一次性用全量历史定门、所有天重算**（非因果）。这是刻意的：
#: 若门限随历史逐日收紧，同一个人会看到 RMSSD 因定义变化而"跳一下"，
#: 看起来像生理变化。L2 本来就是整体重建的，所以前瞻性问题不存在。
REST_HR_REF_Q = 25.0      # 个人参考 = 1min HR 的 P25
REST_HR_MARGIN = 12.0     # 参考之上留 12 bpm 余量
REST_HR_ABS_MAX = 100.0   # 绝对上限，防止参考算出离谱的高门
REST_HR_FALLBACK = 100.0  # 数据太少（<REST_HR_MIN_DAYS）时的兜底门
REST_HR_MIN_DAYS = 3      # 少于这么多天不用个人参考（样本太不代表作息）


def personal_hr_gate(hr1: pd.DataFrame) -> tuple[float, float | None]:
    """算个人静息门 = min(100, P25(1min HR) + 12)。

    返回 ``(gate_bpm, ref_bpm)``；天数不足时返回 ``(100.0, None)`` 并用兜底门。
    用 1min 均值而不是每拍 HR：每拍在低心率段会把 P25 拉得更低（长 RR 占权重）。
    """
    if hr1 is None or not len(hr1):
        return REST_HR_FALLBACK, None
    n_days = hr1["local_day"].nunique()
    vals = hr1["mean_hr"].dropna()
    if n_days < REST_HR_MIN_DAYS or len(vals) < 500:
        return REST_HR_FALLBACK, None
    ref = float(np.percentile(vals, REST_HR_REF_Q))
    return min(REST_HR_ABS_MAX, ref + REST_HR_MARGIN), ref

PARQUET_KW = dict(
    compression="zstd", compression_level=9, use_dictionary=False,
    column_encoding={"day_ts": "DELTA_BINARY_PACKED"},
)


def _con() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    con.execute("PRAGMA disable_progress_bar")
    con.execute(f"SET TimeZone='{TZ}'")
    return con


def _glob(sub: str, table: str | None = None) -> str:
    base = ROOT / "data" / sub / (table or "")
    return (base / "record_id=*" / "*.parquet").as_posix()


def load_all(con) -> dict[str, pd.DataFrame]:
    """一次读全量，附上本地日/本地小时列。数据量 ~10 万行，内存无压力。"""
    ev = con.execute(f"""
        SELECT r_peak_ts, record_id, rr_ms, is_nn, quality, ectopic_class,
               missed_beat_suspect,
               CAST(timezone('{TZ}', r_peak_ts) AS DATE) AS local_day,
               date_part('hour', timezone('{TZ}', r_peak_ts))::INT AS local_hour
        FROM read_parquet('{_glob('events')}', hive_partitioning=true)
        ORDER BY r_peak_ts
    """).fetchdf()
    hrv = con.execute(f"""
        SELECT ts, record_id, usable, artifact_frac, sdnn, rmssd, dfa_a1, dfa_a2,
               dc_ms, ac_ms, mean_hr, n_nn
        FROM read_parquet('{_glob('metrics', 'hrv_5min')}', hive_partitioning=true)
    """).fetchdf()
    hourly = con.execute(f"""
        SELECT hour_ts, record_id, n_beats, mean_hr, rsp_bpm, artifact_frac,
               pause_count_gt2s, pause_count_gt3s, ectopic_count,
               tachycardia_burden_pct, bradycardia_burden_pct
        FROM read_parquet('{_glob('metrics', 'hourly')}', hive_partitioning=true)
    """).fetchdf()
    hr1 = con.execute(f"""
        SELECT ts, mean_hr FROM read_parquet('{_glob('metrics', 'hr_1min')}',
                                             hive_partitioning=true)
        ORDER BY ts
    """).fetchdf()
    for df, col in ((hrv, "ts"), (hourly, "hour_ts"), (hr1, "ts")):
        df["local_day"] = df[col].dt.tz_convert(TZ).dt.date
    # DuckDB 的 DATE 经 fetchdf 会变成 datetime64，另外三张表却是 Python date
    # 对象 —— 两者比较恒为 False（踩过）。统一成 date。
    ev["local_day"] = ev["local_day"].astype("datetime64[ns]").dt.date
    return {"ev": ev, "hrv": hrv, "hourly": hourly, "hr1": hr1}


# ----------------------------------------------------------------------
# 昼夜
# ----------------------------------------------------------------------
def circadian_clock(ev_day: pd.DataFrame) -> dict:
    """用固定时钟窗算夜/日心率与 HR dip。**这是代理口径，不是睡眠分期。**

    **HR dip 的可靠性**：``(day_hr − night_hr) / day_hr`` 只在"日间心率是静息
    清醒基线"时才有意义。如果白天有长时间高心率负荷（运动等），day_hr 被抬高，
    dip 会被算成 40–50%，而生理上的正常值是 10–20%。实测 10-18 就是这种情况
    （日窗 51.8% 的拍子 HR>100，dip 算出 47.7%）。

    所以额外输出 ``day_hr_gt100_pct``（日窗内 HR>100 的拍子占比）和
    ``hr_dip_reliable``；不可靠时 ``hr_dip_pct`` 置 NULL——
    **宁可留空并写明原因，也不给一个会被误读的数字**。
    """
    nn = ev_day[ev_day["is_nn"]]
    out = {
        "night_hr_clock": None, "day_hr_clock": None, "hr_dip_pct": None,
        "hr_dip_normal": None, "night_beats": 0, "day_beats": 0,
        "day_hr_gt100_pct": None, "hr_dip_reliable": False,
    }
    if nn.empty:
        return out
    rr = nn["rr_ms"].to_numpy(dtype=float)
    hr = 60000.0 / rr
    hrs = nn["local_hour"].to_numpy(dtype=int)
    night = (hrs >= NIGHT_H[0]) & (hrs < NIGHT_H[1])
    day = (hrs >= DAY_H[0]) & (hrs < DAY_H[1])
    n_night, n_day = int(night.sum()), int(day.sum())
    out["night_beats"], out["day_beats"] = n_night, n_day
    if n_night >= 60:
        out["night_hr_clock"] = float(np.mean(hr[night]))
    if n_day >= 60:
        out["day_hr_clock"] = float(np.mean(hr[day]))
        out["day_hr_gt100_pct"] = float(100.0 * np.mean(hr[day] > 100.0))
    if (out["night_hr_clock"] and out["day_hr_clock"]
            and out["day_hr_clock"] > 0):
        dip = 100.0 * ((out["day_hr_clock"] - out["night_hr_clock"])
                       / out["day_hr_clock"])
        reliable = bool(
            out["day_hr_gt100_pct"] is not None
            and out["day_hr_gt100_pct"] <= DIP_MAX_DAY_HR_GT100_PCT)
        out["hr_dip_reliable"] = reliable
        if reliable:
            out["hr_dip_pct"] = float(dip)
            out["hr_dip_normal"] = bool(dip >= DIP_NORMAL_PCT)
    return out


def cosinor(ev_day: pd.DataFrame) -> dict:
    """HR = MESOR + A·cos(2πt/24 + φ) 的最小二乘拟合（按小时均值加权等权）。

    需要 >=18 个小时有点，否则返回空字典（半天数据拟合出来的"节律"没有意义）。
    """
    nn = ev_day[ev_day["is_nn"]]
    if nn.empty:
        return {}
    g = (nn.assign(hour_idx=nn["local_hour"])
           .groupby("hour_idx")
           .agg(hr=("rr_ms", lambda s: float(np.mean(60000.0 / s.to_numpy()))),
                n=("rr_ms", "size")))
    g = g[g["n"] >= 60]
    if len(g) < MIN_HOURS_CIRCADIAN:
        return {}
    h = g.index.to_numpy(dtype=float)
    y = g["hr"].to_numpy(dtype=float)
    w = 2.0 * np.pi / 24.0
    X = np.column_stack([np.ones(h.size), np.cos(w * h), np.sin(w * h)])
    coef, *_ = np.linalg.lstsq(X, y, rcond=None)
    resid = y - X @ coef
    ss_res = float(np.sum(resid ** 2))
    ss_tot = float(np.sum((y - y.mean()) ** 2))
    b1, b2 = float(coef[1]), float(coef[2])
    return {
        "cos_mesor_bpm": float(coef[0]),
        "cos_amp_bpm": float(np.hypot(b1, b2)),
        "cos_peak_hour": float((np.arctan2(b2, b1) / w) % 24.0),
        "cos_r2": float(1.0 - ss_res / ss_tot) if ss_tot > 0 else None,
        "cos_n_hours": int(h.size),
    }


# ----------------------------------------------------------------------
# 一天
# ----------------------------------------------------------------------
def _day_level_hrv(rr_all: np.ndarray, nn_mask: np.ndarray,
                   ts_ns: np.ndarray) -> dict:
    """日级 HRV：在**当天完整 NN 序列**上重算，不是拿 5 min 窗求平均。"""
    out: dict = {}
    nn = rr_all[nn_mask]
    if nn.size >= 10:
        td = time_domain(nn)
        out.update({
            "sdnn": td.get("sdnn"), "rmssd": td.get("rmssd"),
            # 注意：time_domain() 的键是 ``mean_rr``，没有 ``mean_nn``。
            # build_metrics.py 里写的是 td.get("mean_nn")，那个键恒为 None。
            "pnn50": td.get("pnn50"), "mean_nn": td.get("mean_rr"),
            "hti": hrv_triangular_index(nn),
        })
        if nn.size >= 200:
            out["tinn"] = tinn(nn)
        out.update(poincare(nn))
        out.update(dfa(nn))
    if nn.size >= 2 * PRSA_L + 5:
        cd, n_anchor = prsa(rr_all, nn_mask, anchor="decel")
        ca, _ = prsa(rr_all, nn_mask, anchor="accel")
        if cd is not None and ca is not None:
            out["dc_ms"] = dc_from_curve(cd)
            out["ac_ms"] = ac_from_curve(ca)
        out["prsa_n_anchor"] = n_anchor
    # 频域（TP/VLF/LF/HF/LFnu/HFnu/LF-HF/1f 斜率）+ 熵 + HRF + 减速跑。
    # 日级时长 ≥2 h 时 ULF 才可用，由 spectral.band_powers 内部判定。
    out.update(MW.long_extras(rr_all[nn_mask]))
    out.update(_sdann(rr_all, nn_mask, ts_ns))
    return out


def _sdann(rr_all: np.ndarray, nn_mask: np.ndarray, ts_ns: np.ndarray) -> dict:
    """SDANN / SDNN index：5 min 段均值的标准差 / 段内 SDNN 的均值。

    **按 5 min 桶分组**，跨记录边界不同桶混不在一起（同一天有两条记录时口径一致）。
    """
    if rr_all.size < 10:
        return {}
    seg = ts_ns // (300 * 10 ** 9)
    key = seg[1:] if seg.size == rr_all.size + 1 else seg
    means, sds = [], []
    for s in np.unique(key):
        v = rr_all[(key == s) & nn_mask]
        if v.size >= 30:
            means.append(float(v.mean()))
            sds.append(float(v.std(ddof=1)))
    out: dict = {"sdann_n_segments": len(means)}
    if len(means) >= 2:
        out["sdann"] = float(np.std(means, ddof=1))
        out["sdnn_index"] = float(np.mean(sds))
    else:
        out["sdann"] = out["sdnn_index"] = None
    return out


def _gaps(ts_ns: np.ndarray) -> dict:
    if ts_ns.size < 2:
        return {"gap_max_s": None, "n_gap_gt60s": None, "n_gap_gt5min": None}
    d = np.diff(np.sort(ts_ns)) / 1e9
    return {
        "gap_max_s": float(d.max()),
        "n_gap_gt60s": int((d > 60).sum()),
        "n_gap_gt5min": int((d > 300).sum()),
    }


def build_day(day, ev: pd.DataFrame, hrv: pd.DataFrame,
              hourly: pd.DataFrame, hr1: pd.DataFrame,
              hr_gate: float = REST_HR_FALLBACK,
              hr_ref: float | None = None) -> dict:
    d = ev[ev["local_day"] == day]
    if d.empty:
        return {}
    nn = d[d["is_nn"]]
    rr_all = d["rr_ms"].to_numpy(dtype=float)
    nn_mask = d["is_nn"].to_numpy()
    ts = d["r_peak_ts"]
    # ⚠️ 不要用 ts.astype("int64")：pandas 对 tz-aware 序列可能给**微秒**
    # （实测 1792246841056000 就是 µs），会让所有拍落进同一个 5 min 段，
    # 导致 sdann 恒为 NULL。显式与 epoch 相减才是单位安全的 ns。
    ts_ns = ((ts - pd.Timestamp("1970-01-01", tz="UTC"))
             // pd.Timedelta(1, unit="ns")).to_numpy(dtype="int64")

    recs = d.groupby("record_id").size().sort_values(ascending=False)
    span_h = (ts.max() - ts.min()).total_seconds() / 3600.0
    n_min = int(hr1[hr1["local_day"] == day].shape[0])

    rec = {
        # day_ts 是"本地日历日零点"这个**绝对时刻**。按 SPEC §1 的全层约定
        # 统一存 UTC（本地零点 = 前一天 16:00Z），显示时再换回本地时区。
        "day_ts": pd.Timestamp(str(day), tz=TZ).tz_convert("UTC"),
        "n_records": int(len(recs)),
        "primary_record_id": str(recs.index[0]),
        "records": "|".join(recs.index.tolist()),
        "t0_local": ts.min(),
        "t_end_local": ts.max(),
        "span_h": float(span_h),
        "coverage_min": n_min,
        "coverage_pct": float(100.0 * n_min / 1440.0),
        "n_beats": int(len(d)),
        "n_nn": int(nn_mask.sum()),
        "nn_pct": float(100.0 * nn_mask.mean()),
        "mean_sqi": float(d["quality"].mean()),
        "artifact_frac": float(1.0 - nn_mask.mean()),
        "mean_hr": float(np.mean(60000.0 / rr_all)),
        "min_hr": float(np.min(60000.0 / rr_all)),
        "max_hr": float(np.max(60000.0 / rr_all)),
        "p05_hr": float(np.percentile(60000.0 / rr_all, 5)),
        "p95_hr": float(np.percentile(60000.0 / rr_all, 95)),
    }
    rec.update(_gaps(ts_ns))
    rec.update(_day_level_hrv(rr_all, nn_mask, ts_ns))
    # HRT / 心律失常模式：日级也能算（10-18 有 28 个早搏，够 HRT_MIN_PVC=20）
    rec.update(MW.hrt_extras(rr_all, nn_mask))
    cls = d["ectopic_class"]
    if "ectopic_class" in d.columns:
        rec.update(MW.arrhythmia_extras(
            rr_all, cls.notna().to_numpy(), cls.to_numpy(dtype=object)))
    else:
        rec.update(MW.arrhythmia_extras(rr_all, None, None))

    # 昼夜：只有当天覆盖足够才输出，否则留 NULL 并写明原因
    circadian_ok = span_h >= MIN_HOURS_CIRCADIAN and n_min / 60.0 >= MIN_HOURS_CIRCADIAN
    circ = circadian_clock(d) if circadian_ok else {
        "night_hr_clock": None, "day_hr_clock": None, "hr_dip_pct": None,
        "hr_dip_normal": None, "night_beats": 0, "day_beats": 0,
        "day_hr_gt100_pct": None, "hr_dip_reliable": False}
    rec.update(circ)
    rec.update(cosinor(d) if circadian_ok else {
        "cos_mesor_bpm": None, "cos_amp_bpm": None, "cos_peak_hour": None,
        "cos_r2": None, "cos_n_hours": 0})
    rec["circadian_ok"] = bool(
        circadian_ok and rec["cos_n_hours"] >= MIN_HOURS_CIRCADIAN)

    # 从 5 min 窗汇总可用性（-1 表示当天没窗口，不冒充 0）
    h = hrv[hrv["local_day"] == day]
    rec["n_hrv_windows"] = int(len(h))
    rec["usable_frac"] = float(h["usable"].mean()) if len(h) else None

    # 从 hourly 汇总：呼吸率取中位数（不平均，避免运动小时拉偏）
    ho = hourly[hourly["local_day"] == day]
    rec["rsp_bpm_median"] = float(ho["rsp_bpm"].median()) if ho["rsp_bpm"].notna().any() else None
    rec["rsp_hours"] = int(ho["rsp_bpm"].notna().sum())
    for src, dst in (("pause_count_gt2s", "pause_gt2s"),
                     ("pause_count_gt3s", "pause_gt3s"),
                     ("ectopic_count", "ectopic_count")):
        rec[dst] = int(ho[src].fillna(0).sum()) if len(ho) else None
    rec["tachy_hours"] = int((ho["tachycardia_burden_pct"].fillna(0) > 0).sum()) if len(ho) else None

    # ---- 静息档（全天，不绑夜间）--------------------------------------
    # 设计要点：HRV 不该"只在夜里看"。睡眠窗口依赖睡眠分期，而我们没有；
    # 用「静息窗」筛出的 HRV 中位，白天只要静息也进窗 —— 所以 HRV 全天都能看。
    # 门是**个人自适应**的（见 personal_hr_gate），不是固定 100 bpm。
    if len(h):
        gate = (h["usable"].fillna(False).astype(bool)
                & (h["mean_hr"] <= hr_gate)
                & (h["n_nn"] >= REST_MIN_NN)).to_numpy()
    else:
        gate = np.zeros(0, dtype=bool)
    g = h[gate] if len(h) else h
    rec["rest_win_n"] = int(len(g))
    rec["rest_frac"] = float(gate.mean()) if len(h) else None
    rec["rest_hr_gate"] = float(hr_gate)
    rec["rest_hr_ref"] = float(hr_ref) if hr_ref is not None else None
    # 静息窗的 HR 水平：跟 RMSSD 一起看，才分得清"HRV 变了"和"HR 变了"
    rec["rest_hr"] = (float(g["mean_hr"].median())
                      if len(g) >= 3 and g["mean_hr"].notna().any() else None)
    for src, dst in (("rmssd", "rest_rmssd"), ("sdnn", "rest_sdnn"),
                     ("dfa_a1", "rest_dfa_a1"), ("dc_ms", "rest_dc_ms"),
                     ("ac_ms", "rest_ac_ms")):
        rec[dst] = (float(g[src].median())
                    if len(g) >= 3 and g[src].notna().any() else None)

    # 静息心率：1min 均值做 30min 滚动中位后取最低 = 当日底盘
    h1 = hr1[hr1["local_day"] == day].set_index("ts")["mean_hr"]
    if len(h1) >= 20:
        roll = h1.rolling("30min", min_periods=20).median()
        rec["resting_hr"] = (float(roll.min()) if roll.notna().any() else None)
    else:
        rec["resting_hr"] = None
    # 高心率分钟数：纯测量事实，不判断是不是运动
    rec["active_min"] = int((h1 > 100.0).sum()) if len(h1) else None

    # ---- RR>2s 口径：事实 vs 停搏候选 ---------------------------------
    # 本库实测 6/6 次 RR>2000ms 经波形复核全是漏检（真实停搏 0 次），
    # 所以日级同时给"事实数"和"扣漏检后的候选数"，不单给一个会被误读的数。
    if "missed_beat_suspect" in d.columns:
        miss = d["missed_beat_suspect"].fillna(False).to_numpy().astype(bool)
    else:
        miss = np.zeros(len(d), dtype=bool)
    rr_big = rr_all > 2000.0
    rec["rr_gt2s_count"] = int(rr_big.sum())
    rec["rr_gt3s_count"] = int((rr_all > 3000.0).sum())
    rec["missed_beat_suspect_count"] = int(miss.sum())
    rec["pause_candidate_gt2s"] = int((rr_big & ~miss).sum())

    rec["formula_version"] = FORMULA_VERSION
    rec["computed_at"] = datetime.now(timezone.utc).replace(tzinfo=None)
    return rec


# ----------------------------------------------------------------------
def build(con, only_day=None) -> pd.DataFrame:
    data = load_all(con)
    # 静息门一次性用全量历史定，供所有天共用（避免逐日换门造成伪跳变）
    hr_gate, hr_ref = personal_hr_gate(data["hr1"])
    print(f"  静息门 = min({REST_HR_ABS_MAX:.0f}, "
          f"P{REST_HR_REF_Q:.0f}+{REST_HR_MARGIN:.0f}) = {hr_gate:.1f} bpm"
          + (f"（个人参考 {hr_ref:.1f}）" if hr_ref is not None
             else f"（兜底：天数<{REST_HR_MIN_DAYS}）"))
    days = sorted(data["ev"]["local_day"].unique())
    if only_day:
        days = [d for d in days if str(d) == str(only_day)]
    rows = [build_day(d, data["ev"], data["hrv"], data["hourly"], data["hr1"],
                      hr_gate=hr_gate, hr_ref=hr_ref)
            for d in days]
    out = pd.DataFrame([r for r in rows if r])
    if out.empty:
        return out
    return out.sort_values("day_ts").reset_index(drop=True)


def write(df: pd.DataFrame) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    dest = OUT / "part-00000.parquet"
    df.to_parquet(dest, index=False, **PARQUET_KW)
    print(f'  {len(df):>5} 天 -> data/metrics/daily/  {dest.stat().st_size/1e3:.1f} KB')


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--day", help="只重建某一天，如 2026-10-18")
    args = ap.parse_args(argv)
    con = _con()
    try:
        df = build(con, args.day)
    finally:
        con.close()
    if df.empty:
        print("没有可建的日")
        return 1
    write(df)
    cols = ["day_ts", "n_records", "span_h", "coverage_pct", "mean_hr",
            "night_hr_clock", "day_hr_clock", "hr_dip_pct", "sdnn", "rmssd",
            "dc_ms", "cos_amp_bpm", "circadian_ok"]
    cols = [c for c in cols if c in df.columns]
    shows = df[cols].copy()
    # day_ts 存的是 UTC，**显示要换回本地**，否则 10-18 会打成 10-17。
    shows["day_ts"] = (pd.to_datetime(shows["day_ts"])
                       .dt.tz_convert(TZ).dt.strftime("%Y-%m-%d"))
    print(shows.to_string(index=False, float_format=lambda v: f"{v:.2f}"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
