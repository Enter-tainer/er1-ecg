"""L2 表级对账：Rust 重放真实 events 产出的桶表 vs `data/metrics/*`（Python 产物）。

验证的是**分桶/聚合**口径（公式级对账见 `reconcile_metrics.py`，误差 1e-14 量级）。
逐格比较：`hr_1min` / `hrv_5min` / `hourly`，跳过每张表的**末桶**（fixture 只截到
3 h，末桶在真实记录里还有后续拍，天然不完整）。

跑法：
    cd rust
    cargo test --release -p ecg-core --test tables_e2e
    cd ..
    .venv\\Scripts\\python.exe rust\\ecg-core\\tests\\compare_tables.py

阈值：相对误差 < 1e-5（差值主要来自 Python 侧 float32 存储 + 分组均值累加精度）。
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
import duckdb

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "nk2" / "pipeline"))
OURS = ROOT / "rust" / "ecg-core" / "target" / "tables-e2e"
RID = "R20261017222040"
TOL = 1e-5

# 列名顺序必须与 tables_e2e.rs 写出的 TSV 一致
COLS = {
    "hr_1min": [
        "ts",
        "n_beats",
        "mean_hr",
        "min_hr",
        "max_hr",
        "mean_rr_ms",
        "artifact_frac",
        "mean_sqi",
        "hours_since_start",
        "hr_p05",
        "hr_p95",
    ],
    "hrv_5min": [
        "ts",
        "n_beats",
        "n_nn",
        "mean_sqi",
        "artifact_frac",
        "mean_hr",
        "min_hr",
        "max_hr",
        "sdnn",
        "rmssd",
        "mean_nn",
        "pnn50",
        "sd1",
        "sd2",
        "sd1_sd2",
        "poincare_ellipse_area",
        "dfa_a1",
        "dfa_a2",
        "dc_ms",
        "ac_ms",
        "tp_ms2",
        "vlf_ms2",
        "lf_ms2",
        "hf_ms2",
        "lf_nu",
        "hf_nu",
        "lf_hf",
        "usable",
    ],
    "hourly": [
        "hour_ts",
        "n_beats",
        "mean_hr",
        "min_hr",
        "max_hr",
        "mean_sqi",
        "artifact_frac",
        "sdnn",
        "rmssd",
        "pnn50",
        "hti",
        "tinn",
        "tachycardia_burden_pct",
        "bradycardia_burden_pct",
        "ectopic_burden_pct",
        "ectopic_per_hour",
        "rr_gt2s_count",
        "pause_count_gt2s",
        "pause_count_gt3s",
        "missed_beat_suspect_count",
    ],
}

con = duckdb.connect()
con.execute("SET TimeZone='UTC'")


def load_ours(table: str):
    p = OURS / f"{table}.tsv"
    if not p.exists():
        raise SystemExit(f"缺 {p}：先跑 cargo test -p ecg-core --test tables_e2e")
    rows = []
    for line in p.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        cells = []
        for v in line.split("\t"):
            if v == "NA":
                cells.append(None)
            elif v in ("0", "1") and COLS[table][len(cells)] == "usable":
                cells.append(bool(int(v)))
            else:
                try:
                    cells.append(float(v))
                except ValueError:
                    cells.append(v)
        rows.append(cells)
    return rows


def load_python(table: str):
    path = f"data/metrics/{table}/record_id=*/part-00000.parquet"
    ts_col = "hour_ts" if table == "hourly" else "ts"
    cols = ", ".join(f'"{c}"' if c != ts_col else f"epoch_ms({ts_col}) AS {ts_col}" for c in COLS[table])
    df = con.execute(
        f"SELECT {cols} FROM read_parquet('{path}', hive_partitioning=true) "
        f"WHERE record_id='{RID}' ORDER BY {ts_col}"
    ).df()
    out = {}
    for rec in df.itertuples(index=False):
        key = int(rec[0])
        out[key] = list(rec)[1:]  # 去掉 ts
    return out


def compare(table: str) -> tuple[int, list[str], float]:
    ours = load_ours(table)
    theirs = load_python(table)
    # 跳过末桶（不完整）
    ours = ours[:-1]
    n_cells = 0
    worst = 0.0
    bad: list[str] = []
    for row in ours:
        key = int(row[0])
        if key not in theirs:
            bad.append(f"{table} ts={key}: Python 侧没有这个桶")
            continue
        py = theirs[key]
        for i, col in enumerate(COLS[table][1:]):
            a, b = row[i + 1], py[i]
            n_cells += 1
            if a is None or b is None:
                if (a is None) != (b is None):
                    bad.append(f"{table}.{col} @{key}: rust={a} python={b}")
                continue
            if isinstance(a, bool) or isinstance(b, bool):
                if bool(a) != bool(b):
                    bad.append(f"{table}.{col} @{key}: rust={a} python={b}")
                continue
            b = float(b)
            a = float(a)
            if b != b:  # NaN
                if a == a:
                    bad.append(f"{table}.{col} @{key}: rust={a} python=NaN")
                continue
            rel = abs(a - b) / max(abs(b), 1e-9)
            worst = max(worst, rel)
            if rel > TOL:
                bad.append(f"{table}.{col} @{key}: rel={rel:.2e} rust={a!r} python={b!r}")
    return n_cells, bad, worst


def main() -> int:
    total_cells = 0
    all_bad: list[str] = []
    print(f"{'table':14s} {'cells':>8s} {'max_rel_err':>12s} {'rows':>6s}")
    for table in COLS:
        n, bad, worst = compare(table)
        rows = len(load_ours(table)) - 1
        total_cells += n
        all_bad.extend(bad)
        print(f"{table:14s} {n:8d} {worst:12.3e} {rows:6d}")

    n, bad, worst = compare_record_summary()
    total_cells += n
    all_bad.extend(bad)
    print(f"{'record_summary':14s} {n:8d} {worst:12.3e} {1:6d}")

    print()
    print(f"合计比对 {total_cells} 格，阈值 {TOL:g}")
    if all_bad:
        print(f"FAILED ({len(all_bad)}):")
        for b in all_bad[:40]:
            print(" -", b)
        if len(all_bad) > 40:
            print(f" ... 另有 {len(all_bad) - 40} 条")
        return 1
    print("PASS: 三张桶表 + record_summary 逐格一致（相对误差 < 1e-5）")
    return 0


# record_summary 的列顺序 = tables_e2e.rs::write_record_summary
SUMMARY_COLS = [
    "t0",
    "t_end",
    "duration_h",
    "n_beats",
    "n_nn",
    "nn_pct",
    "mean_hr",
    "min_hr",
    "max_hr",
    "mean_sqi",
    "sdnn_record",
    "rmssd_record",
    "pnn50_record",
    "hti_record",
    "sd1_record",
    "sd2_record",
    "sdann",
    "sdnn_index",
    "n_5min_segments",
    "tp_ms2",
    "vlf_ms2",
    "lf_ms2",
    "hf_ms2",
    "lf_nu",
    "hf_nu",
    "lf_hf",
    "irregular_burden_pct",
    "irregular_window_count",
    "irregular_window_total",
    "usable_hours",
    "n_hrv_windows",
]


def python_record_summary() -> list:
    """用 nk2 的 build_metrics 在**同一份 3h 事件**上重算 record_summary。"""
    import build_metrics as BM
    import numpy as np
    import pandas as pd  # noqa: F401

    ev = con.execute(
        f"""SELECT r_peak_ts, rr_ms, is_nn, quality, missed_beat_suspect
            FROM read_parquet('data/events/record_id=*/part-00000.parquet',
                              hive_partitioning=true)
            WHERE record_id='{RID}'
              AND epoch_ms(r_peak_ts) < (
                  SELECT epoch_ms(min(r_peak_ts)) + 3*3600*1000
                  FROM read_parquet('data/events/record_id=*/part-00000.parquet',
                                    hive_partitioning=true)
                  WHERE record_id='{RID}')
            ORDER BY r_peak_ts"""
    ).df()
    hr = BM.build_hr_1min(ev, RID)
    hrv = BM.build_hrv_5min(ev, RID)
    summ = BM.build_record_summary(ev, RID, hr, hrv)

    def g(name, scale=1.0):
        v = summ.iloc[0].get(name)
        if v is None or (isinstance(v, float) and np.isnan(v)):
            return None
        if name in ("t0", "t_end"):
            return int(v.value // 1_000_000)
        return float(v) * scale if not isinstance(v, (bool, np.bool_)) else bool(v)

    return [g(c) for c in SUMMARY_COLS]


def compare_record_summary() -> tuple[int, list[str], float]:
    ours = load_ours("record_summary")[0]
    theirs = python_record_summary()
    n_cells = 0
    worst = 0.0
    bad: list[str] = []
    for i, col in enumerate(SUMMARY_COLS):
        a, b = ours[i], theirs[i]
        n_cells += 1
        if a is None or b is None:
            if (a is None) != (b is None):
                bad.append(f"record_summary.{col}: rust={a} python={b}")
            continue
        if isinstance(a, bool) or isinstance(b, bool):
            if bool(a) != bool(b):
                bad.append(f"record_summary.{col}: rust={a} python={b}")
            continue
        a, b = float(a), float(b)
        if b != b:
            continue
        rel = abs(a - b) / max(abs(b), 1e-9)
        worst = max(worst, rel)
        if rel > TOL:
            bad.append(f"record_summary.{col}: rel={rel:.2e} rust={a!r} python={b!r}")
    return n_cells, bad, worst


if __name__ == "__main__":
    sys.exit(main())
