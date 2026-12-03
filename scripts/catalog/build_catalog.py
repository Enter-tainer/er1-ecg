"""把本地三层数据湖编译成 D1 目录索引（catalog.sql）。

职责：只生成「记录行 + 文件行」，不含任何人工编辑字段。
写入语义：每记录先 DELETE 再 INSERT，全部语句放进 D1 `db.batch()` 即单事务；
`records.published_at` 非空 = 该记录已发布（前端只认这个）。

用法::

    py scripts/catalog/build_catalog.py                    # 生成 scripts/catalog/catalog.sql
    py scripts/catalog/build_catalog.py --verify           # 用本地 SQLite 跑一遍并对账
    py scripts/catalog/build_catalog.py --record R2026...  # 只生成一条记录
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import pyarrow.parquet as pq

ROOT = pathlib.Path(__file__).resolve().parents[2]
DATA = ROOT / "data"
OUT = ROOT / "scripts" / "catalog" / "catalog.sql"

SHANGHAI = dt.timezone(dt.timedelta(hours=8))

#: 每记录固定产物：(layer, tbl, 相对 data/ 的目录)
RECORD_FILES = [
    ("signal", None, "signal"),
    ("events", None, "events"),
    ("metrics", "hr_1min", "metrics/hr_1min"),
    ("metrics", "hrv_5min", "metrics/hrv_5min"),
    ("metrics", "hourly", "metrics/hourly"),
    ("metrics", "record_summary", "metrics/record_summary"),
]
#: 跨记录表（无 record_id 分区），record_id 记为 '*'
SHARED_FILES = [("shared", "daily", "metrics/daily")]

VERSIONS = {
    "signal": "l0-2026.10",
    "events": "events-2026.10c",
    "metrics": "metrics-2026.10b",
}


def _iso(v):
    if isinstance(v, (dt.datetime, dt.date)):
        if isinstance(v, dt.datetime) and v.tzinfo is None:
            v = v.replace(tzinfo=dt.timezone.utc)
        return v.astimezone(SHANGHAI).isoformat()
    return v


def file_rows(record_id: str, layer: str, tbl: str | None, rel: str) -> list[tuple]:
    """扫一个目录下所有 parquet，产出 files 表的行。"""
    d = DATA / rel / (f"record_id={record_id}" if layer != "shared" else "")
    out = []
    if not d.exists():
        return out
    for p in sorted(d.glob("*.parquet")):
        md = pq.ParquetFile(p).metadata
        st = md.row_group(0).column(0).statistics if md.num_row_groups else None
        key = p.relative_to(DATA).as_posix()
        out.append((
            record_id, layer, tbl, key, md.num_rows, p.stat().st_size,
            _iso(st.min) if st and st.has_min_max else None,
            _iso(st.max) if st and st.has_min_max else None,
            VERSIONS.get(layer), None,
        ))
    return out


def build(only: str | None = None) -> tuple[list[dict], list[tuple]]:
    man_path = DATA / "meta" / "manifest.json"
    manifest = json.loads(man_path.read_text(encoding="utf-8"))
    recs = [r for r in manifest["records"] if not only or r["record_id"] == only]

    records, files = [], []
    for r in recs:
        rid = r["record_id"]
        got = 0
        for layer, tbl, rel in RECORD_FILES:
            fr = file_rows(rid, layer, tbl, rel)
            files.extend(fr)
            got += len(fr)
        if got < len(RECORD_FILES):
            print(f"  [警告] {rid} 只有 {got}/{len(RECORD_FILES)} 个产物", file=sys.stderr)
        records.append({
            "record_id": rid,
            "t0": r["t0"], "t_end": r["t_end"],
            "n_samples": r["n_samples"], "duration_h": r["duration_h"],
            "n_valid": r.get("n_valid"), "valid_pct": r.get("valid_pct"),
            "n_rr": r.get("n_rr"), "n_nn": r.get("n_nn"), "mean_sqi": r.get("mean_sqi"),
            "signal_version": VERSIONS["signal"],
            "events_version": VERSIONS["events"],
            "metrics_version": VERSIONS["metrics"],
            "source": "file",
            "published_at": int(dt.datetime.now(SHANGHAI).timestamp() * 1000),
        })
    for layer, tbl, rel in SHARED_FILES:
        files.extend(file_rows("*", layer, tbl, rel))
    return records, files


def _q(v):
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def emit(records: list[dict], files: list[tuple]) -> str:
    """生成幂等 SQL：每记录 DELETE 后 INSERT，包在一个事务里。"""
    lines = ["BEGIN TRANSACTION;"]
    for r in records:
        rid = _q(r["record_id"])
        lines.append(f"DELETE FROM files WHERE record_id = {rid};")
        if files:
            vals = ",\n  ".join("(" + ", ".join(_q(x) for x in f) + ")" for f in files
                                if f[0] == r["record_id"])
            if vals:
                lines.append("INSERT INTO files (record_id, layer, tbl, key, rows, bytes, "
                             "t0, t_end, version, etag) VALUES\n  " + vals + ";")
        cols = list(r)
        lines.append(
            f"INSERT INTO records ({', '.join(cols)}) VALUES "
            f"({', '.join(_q(r[c]) for c in cols)})\n"
            f"  ON CONFLICT(record_id) DO UPDATE SET "
            + ", ".join(f"{c} = excluded.{c}" for c in cols if c != "record_id") + ";")
    shared = [f for f in files if f[0] == "*"]
    if shared:
        lines.append("DELETE FROM files WHERE record_id = '*';")
        vals = ",\n  ".join("(" + ", ".join(_q(x) for x in f) + ")" for f in shared)
        lines.append("INSERT INTO files (record_id, layer, tbl, key, rows, bytes, "
                     "t0, t_end, version, etag) VALUES\n  " + vals + ";")
    lines.append("COMMIT;")
    return "\n".join(lines) + "\n"


def verify(records: list[dict], files: list[tuple]) -> bool:
    """在本地 SQLite（D1 兼容）里跑 schema + SQL，再做三方对账。"""
    import sqlite3
    con = sqlite3.connect(":memory:")
    con.executescript((ROOT / "scripts" / "catalog" / "schema.sql").read_text(encoding="utf-8"))
    con.executescript(emit(records, files))
    ok = True

    n_rec = con.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    n_file = con.execute("SELECT COUNT(*) FROM files").fetchone()[0]
    print(f"  records={n_rec}  files={n_file}")

    for r in records:
        rid = r["record_id"]
        n_files = con.execute("SELECT COUNT(*) FROM files WHERE record_id=?", (rid,)).fetchone()[0]
        sig = con.execute("SELECT COALESCE(SUM(rows),0) FROM files "
                          "WHERE record_id=? AND layer='signal'", (rid,)).fetchone()[0]
        if n_files != len(RECORD_FILES):
            print(f"  [FAIL] {rid}: files={n_files} 期望 {len(RECORD_FILES)}")
            ok = False
        if sig != r["n_samples"]:
            print(f"  [FAIL] {rid}: signal rows {sig} != n_samples {r['n_samples']}")
            ok = False
    if ok:
        print("  ✓ 每条记录 6 个产物齐全，signal 行数与 n_samples 一致")
    # 前端两条查询
    rid = records[-1]["record_id"]
    print(f"\n  [查询1] GET /api/records → {con.execute('SELECT COUNT(*) FROM records').fetchone()[0]} 条")
    rows = con.execute("SELECT layer, tbl, rows, bytes FROM files WHERE record_id=? ORDER BY layer, tbl",
                       (rid,)).fetchall()
    print(f"  [查询2] GET /api/catalog/{rid} →")
    for x in rows:
        print(f"          {x[0]:8s} {x[1] or '-':15s} {x[2]:>9,} 行  {x[3]/1024:8.1f} KiB")
    return ok


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--record", help="只生成一条记录")
    ap.add_argument("--verify", action="store_true", help="本地 SQLite 验证 + 对账")
    a = ap.parse_args(argv)

    records, files = build(a.record)
    sql = emit(records, files)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(sql, encoding="utf-8")
    print(f"生成 {OUT.relative_to(ROOT)}  ({len(records)} 条记录, {len(files)} 个文件行, "
          f"{len(sql)/1024:.1f} KiB)")
    if a.verify:
        return 0 if verify(records, files) else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
