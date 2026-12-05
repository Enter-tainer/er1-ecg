"""L2 metrics 层：从 L1 events 派生的指标（**可整层删除重算**，秒级）。

四张表，全部带绝对时间 ``ts``：

====================  ========  ============================================
表                    粒度      用途
====================  ========  ============================================
``hr_1min``           1 分钟    Grafana 心率曲线
``hrv_5min``          5 分钟    HRV 趋势（SDNN/RMSSD/pNN50/LF/HF）
``hourly``            1 小时    早搏负荷 / DC-AC / 信号质量
``record_summary``    1 条记录  概览卡、跨记录对比、导出
====================  ========  ============================================

设计要点
--------
* **允许整层删除**：``rm -rf data/metrics`` 后重跑本脚本即可，最贵的一步是读 L1（2.3 MB）。
* 每行带 ``formula_version`` / ``computed_at``，因为旧代码里 ``ectopic_burden_pct``
  出现过两处同名碰撞（0.1799 vs 0.3326），没有版本号分不清数字是谁算的。
* **不存**可从别处派生的东西（``mv``、``t_sec``、``sample_index``）。

关键指标口径（来自 HRV指标全集调研报告.md）
--------------------------------------------
* SDNN 需要足够长窗口：报告 §6.4 说 60 s 勉强、240 s 稳妥。所以 5 min 窗是安全的，
  但**绝对不能在 1 min 窗上算 SDNN**。
* HTI/TINN 是几何法，1996 原文要求 ≥20 min。所以只在 ``hourly`` 上算。
* pNN50 对量化误差最敏感（实测插值前后差 1.52%），保留但标注。
* LF/HF **不标注"交感/副交感平衡"**：1996 原文措辞就是"considered by some
  investigators"，有争议。

用法::

    py -3 nk2/pipeline/build_metrics.py             # 全量重建
    py -3 nk2/pipeline/build_metrics.py --only hrv_5min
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
import metrics_wire as MW  # noqa: E402
from dc_hrt import PRSA_L, ac_from_curve, dc_from_curve, prsa  # noqa: E402
from features import dfa, resp_rate  # noqa: E402
from metrics import (event_metrics, hrv_triangular_index, nn_filter,  # noqa: E402
                     poincare, time_domain, tinn)

ROOT = Path(__file__).resolve().parents[2]
EVENTS = ROOT / "data" / "events"
OUT = ROOT / "data" / "metrics"

FORMULA_VERSION = "metrics-2026.11"
MV_PER_ADU = 1806.3 / 732119.04

PARQUET_KW = dict(
    compression="zstd", compression_level=9, use_dictionary=False,
    column_encoding={
        "ts": "DELTA_BINARY_PACKED",
        "hour_ts": "DELTA_BINARY_PACKED",
    },
)


def _con() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    con.execute("PRAGMA disable_progress_bar")
    con.execute("SET TimeZone='UTC'")
    return con


def load_events(con, rid: str) -> pd.DataFrame:
    g = (EVENTS / f"record_id={rid}" / "*.parquet").as_posix()
    return con.execute(
        f"SELECT * FROM read_parquet('{g}') ORDER BY r_peak_ts").fetchdf()


def _load_signal(rid: str, need=("ts", "adc", "valid")) -> pd.DataFrame | None:
    """回读 L0 信号（只在需要波形派生量时才调，如呼吸率）。"""
    g = (ROOT / "data" / "signal" / f"record_id={rid}" / "*.parquet").as_posix()
    if not Path(g.replace("*.parquet", "part-00000.parquet")).exists():
        return None
    con = _con()
    con.execute("SET TimeZone='Asia/Shanghai'")
    try:
        return con.execute(
            f"SELECT {', '.join(need)} FROM read_parquet('{g}') ORDER BY ts"
        ).fetchdf()
    finally:
        con.close()


def _meta(df: pd.DataFrame, rid: str) -> pd.DataFrame:
    """加统一的溯源列。"""
    df["record_id"] = rid
    df["formula_version"] = FORMULA_VERSION
    df["computed_at"] = datetime.now(timezone.utc).replace(tzinfo=None)
    return df


def _write(df: pd.DataFrame, table: str, rid: str) -> None:
    dest = OUT / table / f"record_id={rid}" / "part-00000.parquet"
    dest.parent.mkdir(parents=True, exist_ok=True)
    cols = [c for c in df.columns if c != "record_id"]  # record_id 进目录名
    df[cols].to_parquet(dest, index=False, **PARQUET_KW)
    print(f'    {len(df):>7,} 行 -> {table}/{dest.parent.name}/  '
          f'{dest.stat().st_size/1e3:.1f} KB')


# ----------------------------------------------------------------------
# 1 分钟：心率
# ----------------------------------------------------------------------
def build_hr_1min(ev: pd.DataFrame, rid: str) -> pd.DataFrame:
    """按绝对分钟分桶。

    这是唯一"不能从 RR 直接算 SDNN"的粒度——1 min 太短。只给 HR 统计。

    **2026.11 新增 `hr_p05` / `hr_p95`**：该分钟**逐拍瞬时 HR**（`60000/rr_ms`，含非 NN，
    与 `min_hr`/`max_hr` 同源）的 5%/95% 分位。理由：`min_hr`/`max_hr` 对单个残留漏检/误检
    拍完全敏感（一个 RR 翻倍就把 `min_hr` 打到地板、一个 T 波假峰就把 `max_hr` 顶到天花板），
    而分位口径天然免疫 1–2 个孤立极端拍。**不是新口径**，只是同源数据的稳健下沿/上沿。
    """
    d = ev[["r_peak_ts", "rr_ms", "is_nn", "quality"]].copy()
    d["hr"] = 60000.0 / d["rr_ms"]
    d["minute"] = d["r_peak_ts"].dt.floor("min")

    g = d.groupby("minute")
    out = pd.DataFrame({
        "n_beats": g.size(),
        "mean_hr": g["hr"].mean(),
        "min_hr": g["hr"].min(),
        "max_hr": g["hr"].max(),
        "mean_rr_ms": g["rr_ms"].mean(),
        # 该分钟内"非 NN 拍"占比，代理伪影率
        "artifact_frac": 1.0 - g["is_nn"].mean(),
        "mean_sqi": g["quality"].mean(),
    }).reset_index()
    out["hours_since_start"] = (
        out["minute"] - out["minute"].min()).dt.total_seconds() / 3600.0
    # 追加列（顺序与 Rust `parquet_out::hr_1min_columns` 一致：排在版本列之前）。
    # 用 pandas groupby.quantile（内部即 numpy 线性插值），与 Rust metrics::percentile 同口径。
    # **注意**：`out` 已经 reset_index，直接赋 groupby 结果会按 minute 标签对齐→全 NaN，
    # 必须用 `map` 把分钟映射回去（2026.11 踩过一次）。
    out["hr_p05"] = out["minute"].map(g["hr"].quantile(0.05)).astype("float32")
    out["hr_p95"] = out["minute"].map(g["hr"].quantile(0.95)).astype("float32")
    out = out.rename(columns={"minute": "ts"})
    return _meta(out, rid)


# ----------------------------------------------------------------------
# 5 分钟：HRV
# ----------------------------------------------------------------------
def build_hrv_5min(ev: pd.DataFrame, rid: str) -> pd.DataFrame:
    """5 min 窗 HRV。SDNN 在此粒度安全（报告 §6.4：240 s 稳妥）。"""
    d = ev[["r_peak_ts", "rr_ms", "is_nn", "quality"]].copy()
    d["hr"] = 60000.0 / d["rr_ms"]
    d["win"] = d["r_peak_ts"].dt.floor("5min")

    rows = []
    for w, g in d.groupby("win"):
        nn = g.loc[g["is_nn"], "rr_ms"].to_numpy(dtype=float)
        # 元数据列必须在所有分支都写，否则不同记录 schema 不一致
        rec = {
            "ts": w, "n_beats": int(len(g)), "n_nn": int(len(nn)),
            "mean_sqi": float(g["quality"].mean()),
            "artifact_frac": float(1.0 - g["is_nn"].mean()),
        }
        if len(nn) >= 10:
            td = time_domain(nn)
            rec.update({
                "mean_hr": float(np.mean(60000.0 / nn)),
                "min_hr": float(np.min(60000.0 / nn)),
                "max_hr": float(np.max(60000.0 / nn)),
                "sdnn": td.get("sdnn"),
                "rmssd": td.get("rmssd"),
                # ⚠️ time_domain() 返回的键是 mean_rr，不是 mean_nn。
                # 旧代码写 td.get("mean_nn") 恒得 None（实测 0% 填充率）。
                "mean_nn": td.get("mean_rr"),
                "pnn50": td.get("pnn50"),
            })
            rec.update(poincare(nn))       # sd1, sd2, sd1_sd2, poincare_ellipse_area
            # DFA：官方建议 ≥5 min，所以 5 min 窗是下限。实测 14 ms/窗。
            rec.update(dfa(nn))
            # DC/AC（Schmidt 1999 Lancet）：PRSA 相位整流信号平均。
            # 减速锚点 -> DC，加速锚点 -> AC。需要 2L+1=11 拍才够一个 PRSA 窗。
            # 注意：锚点判定用**全部** RR（含非 NN 之外的拍）才能覆盖所有减速点，
            # 但 PRSA 窗口内必须都是 NN，由 prsa() 内部的 valid 掩码保证。
            dc_v = ac_v = n_anchor = None
            rr_all = g["rr_ms"].to_numpy(dtype=float)
            nn_mask = g["is_nn"].to_numpy()
            if rr_all.size >= 2 * PRSA_L + 5:
                cd, n_anchor = prsa(rr_all, nn_mask, anchor="decel")
                ca, _ = prsa(rr_all, nn_mask, anchor="accel")
                if cd is not None and ca is not None:
                    dc_v = dc_from_curve(cd)
                    ac_v = ac_from_curve(ca)
            rec["dc_ms"] = dc_v
            rec["ac_ms"] = ac_v
            rec["prsa_n_anchor"] = n_anchor
            # 频域 + 熵 + HRF/减速跑。某个模块缺失时这里得到 None，不影响其余列。
            rec.update(MW.window_extras(nn))
            # usable：报告要求标注可用性，不可用的窗口 Grafana 应断线而不是画假值
            rec["usable"] = bool(len(nn) >= 100 and rec["artifact_frac"] < 0.2)
        else:
            rec["dfa_a1"] = rec["dfa_a2"] = None
            rec["dc_ms"] = rec["ac_ms"] = rec["prsa_n_anchor"] = None
            rec.update(MW.window_extras(np.empty(0)))
            rec["usable"] = False
        rows.append(rec)

    out = pd.DataFrame(rows).sort_values("ts")
    # SD1 = RMSSD/√2 是恒等式，冗余但用户认知度高，保留
    return _meta(out, rid)


# ----------------------------------------------------------------------
# 小时：早搏 / 几何 HRV / 质量
# ----------------------------------------------------------------------
def build_hourly(ev: pd.DataFrame, rid: str) -> pd.DataFrame:
    """小时级。HTI/TINN 只能在这里算（几何法要求 ≥20 min）。

    呼吸率（EDR）在此粒度算：需要回读 L0 信号，且 EDR 只有在伪影低时可信。

    **早搏口径**：直接读 L1 的 ``ectopic_class``（strict 档，PREM 0.80 / PAUSE
    1.30）。**不再**用 ``metrics.is_ectopic_candidate`` 的宽松 0.85/1.10 ——
    实测那档在 rec1 上给 137 个，strict 给 28 个，厂商报告 27 个，
    宽松档过度检出约 5 倍。
    """
    d = ev[["r_peak_ts", "rr_ms", "is_nn", "quality"]].copy()
    d["hr"] = 60000.0 / d["rr_ms"]
    d["hour"] = d["r_peak_ts"].dt.floor("h")
    # L1 的早搏标记（可能不存在——旧 L1 没有这些列，此时退化为全 False）
    if "ectopic_class" in ev.columns:
        d["is_ectopic"] = ev["ectopic_class"].notna().to_numpy()
        d["is_pvc"] = (ev["ectopic_class"] == "PVC_like").to_numpy()
        d["is_pac"] = (ev["ectopic_class"] == "PAC_like").to_numpy()
        if "ectopic_reliable" in ev.columns:
            d["is_ectopic_rel"] = ev["ectopic_reliable"].fillna(False).to_numpy()
        else:
            d["is_ectopic_rel"] = d["is_ectopic"]
    else:
        d["is_ectopic"] = d["is_pvc"] = d["is_pac"] = d["is_ectopic_rel"] = False
    # 疑似漏检标记（L1 events-2026.10c 起有）：用于把"停搏候选"与"漏检"分开
    d["is_missed"] = (ev["missed_beat_suspect"].fillna(False).to_numpy()
                      if "missed_beat_suspect" in ev.columns
                      else np.zeros(len(ev), dtype=bool))

    # L0 信号只读一次，按小时切片喂给 EDR
    sig = _load_signal(rid, need=("ts", "adc", "valid"))

    rows = []
    for h, g in d.groupby("hour"):
        rr = g["rr_ms"].to_numpy(dtype=float)
        t_sec = (g["r_peak_ts"] - g["r_peak_ts"].iloc[0]
                 ).dt.total_seconds().to_numpy()
        nn = rr[g["is_nn"].to_numpy()]
        # 元数据列在所有分支都写，保证不同记录 schema 一致
        rec = {"hour_ts": h, "n_beats": int(len(g)),
               "mean_hr": float(np.mean(60000.0 / rr)),
               "min_hr": float(np.min(60000.0 / rr)),
               "max_hr": float(np.max(60000.0 / rr)),
               "mean_sqi": float(g["quality"].mean()),
               "artifact_frac": float(1.0 - g["is_nn"].mean())}
        # 呼吸率：只在伪影率低的整点算，否则 EDR 靠 R 峰幅度调制会被淹掉
        rec["rsp_bpm"] = rec["rsp_sd_bpm"] = rec["rsp_cycle_s"] = None
        rec["n_breath"] = None
        if sig is not None and rec["artifact_frac"] < 0.2:
            # 用 Timestamp 比较而非 Timedelta 相加，避开 numpy timedelta 弃用警告
            h_end = h + pd.Timedelta(1, unit="h")
            seg = sig[(sig["ts"] >= h) & (sig["ts"] < h_end)]
            if len(seg) >= 125 * 120:      # 至少 2 分钟才推呼吸
                r = resp_rate(seg["adc"].to_numpy(), seg["valid"].to_numpy())
                if r is not None:
                    rec.update(r)
        if len(nn) >= 30:
            td = time_domain(nn)
            rec.update({"sdnn": td.get("sdnn"), "rmssd": td.get("rmssd"),
                        "pnn50": td.get("pnn50")})
            rec["hti"] = hrv_triangular_index(nn)
            if len(nn) >= 200:
                rec["tinn"] = tinn(nn)
            ev_m = event_metrics(rr, t_sec)
            rec.update({k: ev_m.get(k) for k in (
                "tachycardia_burden_pct", "bradycardia_burden_pct",
                "ectopic_burden_pct", "ectopic_per_hour")})
            # ⚠️ 停搏口径：RR>2 s **不等于**停搏。实测本库 6 次 RR>2000 ms
            # 经回读 L0 波形复核，Pan-Tompkins 在间隙内检出 2–6 个 QRS，
            # **全部是漏检**（大伪影段，峰峰值 9–11.6 mV）。所以：
            #   rr_gt2s_count       = 纯 RR 阈值命中数（事实，不解释）
            #   pause_count_gt2s    = 扣除"疑似漏检"后的停搏候选（需波形复核）
            rec["rr_gt2s_count"] = int(ev_m.get("pause_count_gt2s") or 0)
            n_miss = int((d.loc[g.index, "is_missed"] & (g["rr_ms"] > 2000)).sum())
            rec["pause_count_gt2s"] = max(
                int(ev_m.get("pause_count_gt2s") or 0) - n_miss, 0)
            rec["pause_count_gt3s"] = int(ev_m.get("pause_count_gt3s") or 0)
            rec["missed_beat_suspect_count"] = int(
                d.loc[g.index, "is_missed"].sum())
            # 心律失常模式（小时级：成对/三联/NSVT 这类短时模式在小时粒度上有意义）
            rec.update(MW.arrhythmia_extras(
                rr, g["is_ectopic"].to_numpy(),
                np.where(g["is_pvc"].to_numpy(), "PVC_like",
                         np.where(g["is_pac"].to_numpy(), "PAC_like", None))))
            rec.update(MW.irregularity_extras(rr, t_sec))
            # ⚠️ HRT **不在这里算**：小时窗只看到 1–4 个室早，永远达不到
            # HRT_MIN_PVC=20，实测 hourly 的 to_pct/ts_ms_per_beat 填充率 0%。
            # HRT 是记录级指标，在 build_record_summary 里算。
        # 早搏计数：来自 L1 strict 档，**不是** event_metrics 的宽松候选
        rec["ectopic_count"] = int(g["is_ectopic"].sum())
        rec["ectopic_reliable_count"] = int(g["is_ectopic_rel"].sum())
        rec["pvc_like_count"] = int(g["is_pvc"].sum())
        rec["pac_like_count"] = int(g["is_pac"].sum())
        # HRT 列在小时表里恒为 NULL，仅为了让 schema 与其他粒度一致。
        # 理由见上：小时窗的室早数远达不到 HRT_MIN_PVC=20。
        rec.update({k: None for k in MW.HRT_COLS})
        rows.append(rec)

    out = pd.DataFrame(rows).sort_values("hour_ts")
    return _meta(out, rid)


# ----------------------------------------------------------------------
# 记录级汇总
# ----------------------------------------------------------------------
def build_record_summary(ev: pd.DataFrame, rid: str,
                         hr: pd.DataFrame, hrv: pd.DataFrame) -> pd.DataFrame:
    """一条记录一行。给概览卡/导出用，**不给 Grafana 时序**。

    ⚠️ **命名修正**：旧列的 ``sdnn_24h`` / ``rmssd_24h`` / ``pnn50_24h`` /
    ``hti_24h`` / ``sd1_24h`` / ``sd2_24h`` 是**骗人的**——窗口不是 24 h，而是
    "整条记录"（本库实测 15.0 h 和 8.5 h）。两条时长差 1.75 倍的记录，SDNN
    205 对 132 根本没有可比性。现在改名为 ``*_record`` 并在 docstring 写明。
    真正的日级 24 h 指标在 L2 ``daily`` 表（跨记录按本地日历日拼接）。
    """
    rr = ev["rr_ms"].to_numpy(dtype=float)
    nn = ev.loc[ev["is_nn"], "rr_ms"].to_numpy(dtype=float)
    hr_all = 60000.0 / rr
    rec = {
        "t0": ev["r_peak_ts"].min(),
        "t_end": ev["r_peak_ts"].max(),
        "duration_h": (ev["r_peak_ts"].max() - ev["r_peak_ts"].min()
                       ).total_seconds() / 3600.0,
        "n_beats": int(len(ev)),
        "n_nn": int(len(nn)),
        "nn_pct": 100.0 * len(nn) / max(len(ev), 1),
        "mean_hr": float(np.mean(hr_all)),
        "min_hr": float(np.min(hr_all)),
        "max_hr": float(np.max(hr_all)),
        "mean_sqi": float(ev["quality"].mean()),
    }
    if len(nn) >= 10:
        td = time_domain(nn)
        rec.update({
            "sdnn_record": td.get("sdnn"),
            "rmssd_record": td.get("rmssd"),
            "pnn50_record": td.get("pnn50"),
            "hti_record": hrv_triangular_index(nn),
        })
        pc = poincare(nn)
        rec["sd1_record"], rec["sd2_record"] = pc.get("sd1"), pc.get("sd2")
        # SDANN / SDNN index（要求 ≥24h 才严谨，本数据仅 8-15h，仍算但要看时长）
        seg = (ev["r_peak_ts"] - ev["r_peak_ts"].min()
               ).dt.total_seconds().to_numpy() // 300
        means, sds = [], []
        nn_mask = ev["is_nn"].to_numpy()
        for s in np.unique(seg):
            v = rr[(seg == s) & nn_mask]
            if v.size >= 30:
                means.append(v.mean())
                sds.append(v.std(ddof=1))
        if len(means) >= 2:
            rec["sdann"] = float(np.std(means, ddof=1))
            rec["sdnn_index"] = float(np.mean(sds))
            rec["n_5min_segments"] = len(means)
        # 频域/熵/HRF/减速跑（记录级；>2h 时 ULF 才可用）
        rec.update(MW.long_extras(nn))
    # HRT（需要全 RR + NN 掩码）
    rec.update(MW.hrt_extras(rr, ev["is_nn"].to_numpy()))
    # 心律失常模式 / 不规则负荷（读 L1 早搏标记）
    emask, ecarr = MW.ectopic_cols_from_events(ev)
    t_sec = (ev["r_peak_ts"] - ev["r_peak_ts"].min()).dt.total_seconds().to_numpy()
    rec.update(MW.arrhythmia_extras(rr, emask, ecarr))
    rec.update(MW.irregularity_extras(rr, t_sec))
    # CVHR 不接线：校准失败（运动段阴性对照 100% 阳性），理由见
    # spectral.cvhr_minutes 的 docstring 与 设计记录（未公开） §7。
    # 早搏计数（来自 L1 strict 档）
    if emask is not None:
        rec["ectopic_count"] = int(emask.sum())
        rec["ectopic_per_hour"] = float(emask.sum() / max(rec["duration_h"], 1e-9))
        if "ectopic_class" in ev.columns:
            rec["pvc_like_count"] = int((ev["ectopic_class"] == "PVC_like").sum())
            rec["pac_like_count"] = int((ev["ectopic_class"] == "PAC_like").sum())
            # ⚠️ PVC/PAC 的二分是**形态学推断**：单导无法区分室早与伴室内差异
            # 传导的房早。实测 rec1 判 93% PVC_like，而厂商报告 81% 室上性，
            # 方向相反。所以下游**不要**把 pvc_like_count 当 PVC 负荷报。
        if "ectopic_reliable" in ev.columns:
            rec["ectopic_reliable_count"] = int(
                ev["ectopic_reliable"].fillna(False).sum())

    # 天级聚合（一天可能被判给多条记录时，这里按记录给）
    rec["usable_hours"] = float(hrv["usable"].sum() * 5 / 60
                                if "usable" in hrv.columns else np.nan)
    rec["n_hrv_windows"] = int(len(hrv))
    return _meta(pd.DataFrame([rec]), rid)


# ----------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    global EVENTS, OUT
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--only", choices=["hr_1min", "hrv_5min", "hourly",
                                       "record_summary"])
    ap.add_argument("--record")
    ap.add_argument("--events", type=Path, default=None,
                    help="L1 events 根目录（默认 data/events）。A/B 对照请指到 "
                         ".tmp/detector/out/events")
    ap.add_argument("--out", type=Path, default=None,
                    help="输出根目录（默认 data/metrics）。对照实验请指到 "
                         ".tmp/detector/out/metrics，**不要**原地覆盖 data/")
    args = ap.parse_args(argv)
    if args.events:
        EVENTS = args.events
    if args.out:
        OUT = args.out

    con = _con()
    g = (EVENTS / "record_id=*" / "*.parquet").as_posix()
    rids = [r[0] for r in con.execute(
        f"SELECT DISTINCT record_id FROM read_parquet('{g}', "
        f"hive_partitioning=true) ORDER BY 1").fetchall()]
    if args.record:
        rids = [args.record]
    print(f"L2 metrics: {len(rids)} 条记录 (formula {FORMULA_VERSION}, "
          f"events={EVENTS}, out={OUT})")

    for rid in rids:
        print(f'\n  [{rid}]')
        ev = load_events(con, rid)
        hr = build_hr_1min(ev, rid)
        hrv = build_hrv_5min(ev, rid)
        hourly = build_hourly(ev, rid)
        summ = build_record_summary(ev, rid, hr, hrv)

        if not args.only or args.only == "hr_1min":
            _write(hr, "hr_1min", rid)
        if not args.only or args.only == "hrv_5min":
            _write(hrv, "hrv_5min", rid)
        if not args.only or args.only == "hourly":
            _write(hourly, "hourly", rid)
        if not args.only or args.only == "record_summary":
            _write(summ, "record_summary", rid)
    return 0


if __name__ == "__main__":
    sys.exit(main())
