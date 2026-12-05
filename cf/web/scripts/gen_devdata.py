"""生成 cf/web/public/devdata/：把本地 data/ 的 parquet 按云端 R2 键名摆好，并生成 catalog.json。

前端 prod 走 Worker（/api/records + /f/<key>）；dev 没有 Worker，就用这份静态数据跑同一套代码。
键名严格按 docs/cloud-native-plan.md §3：
    data/signal|events/record_id=<RID>/data.parquet
    data/metrics/<tbl>/record_id=<RID>/data.parquet
    data/metrics/daily/data.parquet                （跨记录单对象；§3 写的 record_id=* 是通配语义，落不成真实键）

只复制看板/入库页用得到的对象；signal 体积大，只给最新一条记录，缺的会在页面上报错（不伪造）。
"""
from __future__ import annotations

import json
import shutil
from datetime import timezone, timedelta
from pathlib import Path

import duckdb
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[3]
DATA = ROOT / "data"
OUT = Path(__file__).resolve().parents[1] / "devdata"

SH = timezone(timedelta(hours=8))
METRIC_TABLES = ("hr_1min", "hrv_5min", "hourly", "record_summary")

con = duckdb.connect()
con.execute("SET TimeZone='Asia/Shanghai'")
con.execute("PRAGMA disable_progress_bar")

OUT.mkdir(parents=True, exist_ok=True)
if (OUT / "data").exists():
    shutil.rmtree(OUT / "data")

copied = 0
total_bytes = 0


def iso(v) -> str | None:
    if v is None:
        return None
    return v.astimezone(SH).isoformat()


def put(src: Path, key: str) -> dict:
    """复制对象到 devdata，返回 files[] 里的一行（rows/bytes/t0/t_end/version 取自 parquet 元数据）。"""
    global copied, total_bytes
    dst = OUT / key
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    pf = pq.ParquetFile(src)
    md = pf.metadata
    names = pf.schema_arrow.names
    tcol = "ts" if "ts" in names else ("hour_ts" if "hour_ts" in names else ("r_peak_ts" if "r_peak_ts" in names else None))
    t0 = t_end = None
    if tcol is not None:
        idx = names.index(tcol)
        lo = hi = None
        for g in range(md.num_row_groups):
            st = md.row_group(g).column(idx).statistics
            if st is None:
                continue
            lo = st.min if lo is None else min(lo, st.min)
            hi = st.max if hi is None else max(hi, st.max)
        t0, t_end = iso(lo), iso(hi)
    ver = None
    if "formula_version" in names:
        st = md.row_group(0).column(names.index("formula_version")).statistics
        ver = st.min.decode() if st and isinstance(st.min, bytes) else (st.min if st else None)
    copied += 1
    nbytes = dst.stat().st_size
    total_bytes += nbytes
    return {"key": key, "rows": md.num_rows, "bytes": nbytes, "t0": t0, "t_end": t_end, "version": ver}


def layer_of(table: str) -> str:
    if table == "signal":
        return "signal"
    if table == "events":
        return "events"
    return "metrics"


# ---- 逐记录构造 records[] ----
rids = sorted(p.name.split("=", 1)[1] for p in (DATA / "signal").glob("record_id=*"))
latest = rids[-1]
signal_rids = {latest}                       # signal 体积大，只放最新一条
events_rids = set(rids[-2:])                 # events 只放最近两条

records = []
for rid in rids:
    summ = DATA / "metrics" / "record_summary" / f"record_id={rid}" / "part-00000.parquet"
    row = con.sql(
        "SELECT t0, t_end, duration_h, n_beats, n_nn, nn_pct, mean_sqi, mean_hr, min_hr, max_hr, formula_version "
        "FROM read_parquet(?)",
        params=[str(summ).replace("\\", "/")],
    ).fetchone()
    t0, t_end, dur_h, n_beats, n_nn, nn_pct, mean_sqi, mean_hr, min_hr, max_hr, mv = row

    files: list[dict] = []
    sig_src = DATA / "signal" / f"record_id={rid}" / "part-00000.parquet"
    if rid in signal_rids:
        f = put(sig_src, f"data/signal/record_id={rid}/data.parquet")
        f.update(layer="signal", tbl="signal")
        files.append(f)
    ev_src = DATA / "events" / f"record_id={rid}" / "part-00000.parquet"
    if rid in events_rids:
        f = put(ev_src, f"data/events/record_id={rid}/data.parquet")
        f.update(layer="events", tbl="events")
        files.append(f)
    for tbl in METRIC_TABLES:
        src = DATA / "metrics" / tbl / f"record_id={rid}" / "part-00000.parquet"
        if not src.exists():
            continue
        f = put(src, f"data/metrics/{tbl}/record_id={rid}/data.parquet")
        f.update(layer="metrics", tbl=tbl)
        files.append(f)

    # n_samples / n_valid 现算（本地 devdata 需要真实值；云端由 commit 写入）
    n_samples = pq.ParquetFile(sig_src).metadata.num_rows if sig_src.exists() else 0
    n_invalid = 0
    if sig_src.exists():
        n_invalid = con.sql(
            "SELECT count(*) FILTER (WHERE NOT valid) FROM read_parquet(?)",
            params=[str(sig_src).replace("\\", "/")],
        ).fetchone()[0]
    n_valid = n_samples - n_invalid

    records.append({
        "record_id": rid,
        "t0": iso(t0),
        "t_end": iso(t_end),
        "n_samples": int(n_samples),
        "duration_h": float(dur_h),
        "n_valid": int(n_valid),
        "valid_pct": round(100.0 * n_valid / max(1, n_samples), 2),
        "n_rr": int(n_beats),
        "n_nn": int(n_nn),
        "mean_sqi": float(mean_sqi) if mean_sqi is not None else None,
        "mean_hr": float(mean_hr) if mean_hr is not None else None,
        "min_hr": float(min_hr) if min_hr is not None else None,
        "max_hr": float(max_hr) if max_hr is not None else None,
        "signal_version": "l0-1" if sig_src.exists() else None,
        "events_version": None,
        "metrics_version": mv,
        "source": "file",
        "published_at": 0,
        "files": files,
    })

# daily：跨记录单对象
src = DATA / "metrics" / "daily" / "part-00000.parquet"
daily_file = put(src, "data/metrics/daily/data.parquet")
daily_file.update(layer="metrics", tbl="daily")

# 回填版本号
for r in records:
    for f in r["files"]:
        if f["tbl"] == "signal":
            f["version"] = r["signal_version"]
        elif f["tbl"] == "events":
            f["version"] = r["events_version"] or "events-2026.10c"
        elif f["tbl"] != "daily":
            f["version"] = f["version"] or r["metrics_version"]

catalog = {
    "records": records,
    "files": [daily_file],          # 跨记录共享对象（daily）不属于任何单条记录
    "count": len(records),
    "limit": 500,
    "offset": 0,
    "source": "devdata",
    "generated_at": "2026-10-29",
}
(OUT / "catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, indent=1), encoding="utf-8")

print("records:", len(records), "objects:", copied, "bytes: %.2f MB" % (total_bytes / 1e6))
print("latest:", latest)
for r in records[-3:]:
    print(" ", r["record_id"], r["t0"], "files=%d" % len(r["files"]), "n_samples=%d" % r["n_samples"])
print("daily:", daily_file["rows"], "rows")



