"""从 `data/metrics/daily/part-00000.parquet` 生成 daily 的 D1 表结构与列清单。

## 为什么不是一张表

Cloudflare D1 **单表最多 100 列**（官方 Limits；含主键）。`daily` 有 109 列，所以
拆成两张表：

- `daily`：仪表盘和常用分析需要的 92 列（+ `day` 主键 = 93 列）；前端只读这张表；
- `daily_extra`：频域 / HRT / 分形等 17 列（+ `day` 主键 = 18 列），需要时 JOIN。

两张表都以本地日 `day`（YYYY-MM-DD）为主键，`day_ts` 是 ISO8601 +08:00。

## 用法

    .venv\\Scripts\\python.exe scripts/catalog/gen_daily_d1.py
    # 检查当前 schema 是否与 daily parquet 一致（不一致退出 1）
    .venv\\Scripts\\python.exe scripts/catalog/gen_daily_d1.py --check

生成物（都要提交）：
    cf/worker/schema_daily.sql
    scripts/catalog/daily_tables.json

daily 的列以后变了：重跑本脚本，再 `wrangler d1 execute DB --remote --file=schema_daily.sql`
（只加列需要 `ALTER TABLE`；本脚本只生成 CREATE，新列请手写迁移）。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[2]
DAILY = ROOT / "data" / "metrics" / "daily" / "part-00000.parquet"
SCHEMA_OUT = ROOT / "cf" / "worker" / "schema_daily.sql"
JSON_OUT = Path(__file__).resolve().parent / "daily_tables.json"

#: 前端 + 常用分析要用的列（其余进 daily_extra）。
#: 顺序就是建表顺序；`day` 由脚本自动加在最前。
CORE = [
    "day_ts",
    "n_records",
    "primary_record_id",
    "records",
    "t0_local",
    "t_end_local",
    "span_h",
    "coverage_min",
    "coverage_pct",
    "n_beats",
    "n_nn",
    "nn_pct",
    "mean_sqi",
    "artifact_frac",
    "mean_hr",
    "min_hr",
    "max_hr",
    "p05_hr",
    "p95_hr",
    "gap_max_s",
    "n_gap_gt60s",
    "n_gap_gt5min",
    "sdnn",
    "rmssd",
    "pnn50",
    "mean_nn",
    "hti",
    "tinn",
    "sd1",
    "sd2",
    "sd1_sd2",
    "poincare_ellipse_area",
    "dfa_a1",
    "dfa_a2",
    "dc_ms",
    "ac_ms",
    "prsa_n_anchor",
    "night_hr_clock",
    "day_hr_clock",
    "hr_dip_pct",
    "hr_dip_normal",
    "night_beats",
    "day_beats",
    "day_hr_gt100_pct",
    "hr_dip_reliable",
    "cos_mesor_bpm",
    "cos_amp_bpm",
    "cos_peak_hour",
    "cos_r2",
    "cos_n_hours",
    "circadian_ok",
    "n_hrv_windows",
    "usable_frac",
    "rsp_bpm_median",
    "rsp_hours",
    "pause_gt2s",
    "pause_gt3s",
    "ectopic_count",
    "tachy_hours",
    "rest_win_n",
    "rest_frac",
    "rest_hr_gate",
    "rest_hr_ref",
    "rest_hr",
    "rest_rmssd",
    "rest_sdnn",
    "rest_dfa_a1",
    "rest_dc_ms",
    "rest_ac_ms",
    "resting_hr",
    "active_min",
    "n_vpcs",
    "to_pct",
    "ts_ms_per_beat",
    "tt",
    "hrt_class",
    "hrt_usable",
    "couplets",
    "triplets",
    "nsvt",
    "bigeminy_runs",
    "pvc_burden_pct",
    "pac_burden_pct",
    "rr_gt2s_count",
    "rr_gt3s_count",
    "missed_beat_suspect_count",
    "pause_candidate_gt2s",
    "sdann_n_segments",
    "sdann",
    "sdnn_index",
    "formula_version",
    "computed_at",
]
# ^ 92 列；+ day 主键 = 93，低于 D1 的 100 列上限。

STRING_COLS = {"primary_record_id", "records", "formula_version"}
TIME_COLS = {"day_ts", "t0_local", "t_end_local", "computed_at"}
BOOL_COLS = {"hr_dip_normal", "hr_dip_reliable", "circadian_ok", "hrt_usable"}


def sql_type(name: str, arrow_type) -> str:
    if name in STRING_COLS or name in TIME_COLS:
        return "TEXT"
    if name in BOOL_COLS:
        return "INTEGER"  # D1/SQLite 没有 BOOLEAN；0/1
    t = str(arrow_type)
    if t.startswith(("int", "uint", "bool")):
        return "INTEGER"
    return "REAL"


def generate(daily: Path = DAILY) -> dict:
    if not daily.exists():
        raise SystemExit(f"[FAIL] 找不到 {daily}，先在本地跑 build_daily.py")
    schema = pq.ParquetFile(daily).schema_arrow
    names = list(schema.names)
    if len(names) != len(set(names)):
        raise SystemExit("[FAIL] daily parquet 有重名列")
    unknown = [c for c in CORE if c not in names]
    if unknown:
        raise SystemExit(f"[FAIL] CORE 里有 parquet 不存在的列: {unknown}")
    extra = [n for n in names if n not in CORE]
    tables = {
        "daily": [{"name": c, "sql_type": sql_type(c, schema.field(c).type)} for c in CORE],
        "daily_extra": [{"name": c, "sql_type": sql_type(c, schema.field(c).type)} for c in extra],
    }
    for table, cols in tables.items():
        total = len(cols) + 1  # + day PK
        if total > 100:
            raise SystemExit(f"[FAIL] {table} 有 {total} 列（含 day），超过 D1 的 100 列上限")
    return {
        "source": str(DAILY.relative_to(ROOT)).replace("\\", "/"),
        "generated_by": "scripts/catalog/gen_daily_d1.py",
        "note": "D1 单表最多 100 列；daily 109 列拆成 daily + daily_extra，前端只读 daily。",
        "tables": tables,
    }


def render_sql(spec: dict) -> str:
    lines = [
        "-- 由 scripts/catalog/gen_daily_d1.py 生成，请勿手改。",
        "-- daily 有 109 列，超过 D1 单表 100 列上限，拆成 daily + daily_extra。",
        "-- 应用：pnpm db:local / pnpm db:remote（会先跑 schema.sql，再跑本文件）",
        "",
    ]
    for table in ("daily", "daily_extra"):
        cols = spec["tables"][table]
        lines.append(f"CREATE TABLE IF NOT EXISTS {table} (")
        lines.append("  day TEXT PRIMARY KEY,")
        for c in cols:
            lines.append(f"  {c['name']} {c['sql_type']},")
        lines[-1] = lines[-1].rstrip(",")  # 最后一行去掉逗号
        lines.append(");")
        if table == "daily":
            lines.append("CREATE INDEX IF NOT EXISTS idx_daily_day_ts ON daily(day_ts);")
        lines.append("")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只检查生成物是否与 parquet 一致")
    ap.add_argument("--daily", type=Path, default=DAILY, help=f"daily parquet（默认 {DAILY}）")
    args = ap.parse_args(argv)
    spec = generate(args.daily)
    sql = render_sql(spec)
    rendered_json = json.dumps(spec, ensure_ascii=False, indent=1) + "\n"

    if args.check:
        bad = 0
        if not SCHEMA_OUT.exists() or SCHEMA_OUT.read_text(encoding="utf-8") != sql:
            print(f"[FAIL] {SCHEMA_OUT} 与 daily parquet 不一致，重跑 gen_daily_d1.py")
            bad = 1
        if not JSON_OUT.exists() or JSON_OUT.read_text(encoding="utf-8") != rendered_json:
            print(f"[FAIL] {JSON_OUT} 与 daily parquet 不一致，重跑 gen_daily_d1.py")
            bad = 1
        if not bad:
            print("✓ schema_daily.sql / daily_tables.json 与 daily parquet 一致")
        return bad

    SCHEMA_OUT.write_text(sql, encoding="utf-8")
    JSON_OUT.write_text(rendered_json, encoding="utf-8")
    print(f"✓ {SCHEMA_OUT.relative_to(ROOT)}")
    print(f"✓ {JSON_OUT.relative_to(ROOT)}")
    for table, cols in spec["tables"].items():
        print(f"  {table}: {len(cols) + 1} 列（含 day）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
