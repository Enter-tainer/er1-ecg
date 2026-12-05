"""parquet 契约的 DuckDB 侧验收（可复跑，CI 用）。

做四件事（任何一项失败即 exit 1）：

1. **schema 逐列比对**：本 crate 产出的 6 个对象 vs `data/` 里 Python 产出的同名表，
   比较 `DESCRIBE` 的 `column_name` / `column_type`（含列顺序）。
2. **编码**：逐 row group 逐列断言 `compression = ZSTD`、`dictionary_page_offset IS NULL`、
   整数列 `encodings` 含 `DELTA_BINARY_PACKED`。
3. **row group**：`signal` 每个 row group 行数 = 150_000（末组除外），单 group 字节为几百 KB 量级。
4. **体积**：`signal` ≤ 1.3 B/点（基准 1.268）。

跑法（先跑 Rust 侧生成产物）：
    cd rust
    cargo test --release -p ecg-core --test parquet_contract
    cd ..
    .venv\\Scripts\\python.exe rust\\ecg-core\\tests\\verify_parquet_duckdb.py

产物目录可用 `ECG_PARQUET_OUT` 覆盖；`data/` 目录假定在仓库根。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
import duckdb

ROOT = Path(__file__).resolve().parents[3]  # lepu/
OUR = Path(os.environ.get("ECG_PARQUET_OUT", ROOT / "rust" / "ecg-core" / "target" / "parquet-check"))
DATA = ROOT / "data"

TABLES = ["signal", "events", "hr_1min", "hrv_5min", "hourly", "record_summary"]
METRIC_TABLES = {"hr_1min", "hrv_5min", "hourly", "record_summary"}
RID = "R20261017222040"
ROW_GROUP_ROWS = 125 * 60 * 20
MAX_BYTES_PER_POINT = 1.30

con = duckdb.connect()
con.execute("PRAGMA disable_progress_bar")

failures: list[str] = []
notes: list[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"  ok   {msg}")
    else:
        print(f"  FAIL {msg}")
        failures.append(msg)


#: §8「暂 NULL」+ 维护者裁决的列：这些列**必须存在**且整列为 NULL。
#: 加进来是为了防止以后有人"顺手填上"用替代口径的值导致同列名两套公式。
MUST_BE_NULL = {
    "signal": [],
    "events": [
        "morph_corr",
        "prominence_ratio",
        "qrs_width_ms",
        "ectopic_class",
        "ectopic_rule",
        "artifact_suspect",
        "ectopic_reliable",
    ],
    "hr_1min": [],
    "hrv_5min": [
        "prsa_n_anchor",
        "ulf_ms2",
        "f_slope",
        "sampen",
        "pip",
        "ials",
        "pss",
        "pas",
        "dr2",
        "dr4",
        "dr8",
    ],
    "hourly": [
        "rsp_bpm",
        "rsp_sd_bpm",
        "rsp_cycle_s",
        "n_breath",
        "rsp_band_frac",
        "pvc_burden_pct",
        "pac_burden_pct",
        "irregular_burden_pct",
        "irregular_window_count",
        "irregular_window_total",
        "n_vpcs",
        "to_pct",
        "ts_ms_per_beat",
        "tt",
        "hrt_class",
        "hrt_usable",
    ],
    "record_summary": [
        "ulf_ms2",
        "f_slope",
        "sampen",
        "pip",
        "ials",
        "pss",
        "pas",
        "dr2",
        "dr4",
        "dr8",
        "n_vpcs",
        "to_pct",
        "ts_ms_per_beat",
        "tt",
        "hrt_class",
        "hrt_usable",
        "pvc_burden_pct",
        "pac_burden_pct",
        "ectopic_per_hour",
    ],
}


def our_file(table: str) -> Path:
    p = OUR / table / f"record_id={RID}" / "data.parquet"
    if not p.exists():
        p = OUR / table / "data.parquet"
    return p


def data_file(table: str) -> Path | None:
    sub = DATA / table if table in ("signal", "events") else DATA / "metrics" / table
    cands = sorted(sub.glob("record_id=*/part-00000.parquet"))
    if not cands:
        cands = sorted(sub.glob("record_id=*/data.parquet"))
    if not cands:
        return None
    return cands[0]


def describe(path: Path) -> list[tuple[str, str]]:
    df = con.sql(f"DESCRIBE SELECT * FROM read_parquet('{path.as_posix()}')").df()
    return list(zip(df["column_name"], df["column_type"]))


# ---------------------------------------------------------------------------
# 1. schema
# ---------------------------------------------------------------------------
print("== 1. schema 逐列比对（本 crate vs data/）==")
for table in TABLES:
    of = our_file(table)
    if not of.exists():
        check(False, f"{table}: 缺产物 {of}")
        continue
    ours = describe(of)
    df = data_file(table)
    if df is None:
        notes.append(f"{table}: data/ 下没有基线文件，只检查本产物 ({len(ours)} 列)")
        print(f"  note {table}: data/ 无基线，跳过比对（{len(ours)} 列）")
        continue
    theirs = describe(df)
    if ours == theirs:
        print(f"  ok   {table}: {len(ours)} 列全部一致")
    else:
        only_ours = [c for c in ours if c not in theirs]
        only_theirs = [c for c in theirs if c not in ours]
        diff_type = [
            (a, b) for a, b in zip(ours, theirs) if a[0] == b[0] and a[1] != b[1]
        ]
        check(
            False,
            f"{table}: schema 不一致（多出 {only_ours} / 缺少 {only_theirs} / 类型差异 {diff_type}）",
        )

# ---------------------------------------------------------------------------
# 2/3. 编码 + row group
# ---------------------------------------------------------------------------
print("\n== 2/3. 编码契约与 row group ==")
for table in TABLES:
    of = our_file(table)
    if not of.exists():
        check(False, f"{table}: 缺产物")
        continue
    md = con.sql(f"SELECT * FROM parquet_metadata('{of.as_posix()}')").df()
    ptype_col = "type" if "type" in md.columns else "physical_type"
    bad_comp = md[md["compression"].str.upper() != "ZSTD"]
    bad_dict = md[md["dictionary_page_offset"].notna()]
    int_rows = md[md[ptype_col].isin(["INT32", "INT64"])]
    bad_delta = int_rows[
        ~int_rows["encodings"].str.contains("DELTA_BINARY_PACKED", regex=False)
    ]
    check(len(bad_comp) == 0, f"{table}: 所有列 chunk compression=ZSTD")
    check(len(bad_dict) == 0, f"{table}: 所有列 dictionary_page_offset IS NULL")
    check(len(bad_delta) == 0, f"{table}: 整数列均有 DELTA_BINARY_PACKED")

    groups = (
        md.groupby("row_group_id")
        .agg(
            rows=("row_group_num_rows", "first"),
            bytes=("row_group_bytes", "first"),
        )
        .reset_index()
    )
    if table == "signal":
        rows = list(groups["rows"])
        check(
            all(r == ROW_GROUP_ROWS for r in rows[:-1]) and rows[-1] <= ROW_GROUP_ROWS,
            f"signal: row group 行数 = 150000（末组 {rows[-1]}）→ {rows}",
        )
        sizes = list(groups["bytes"])
        check(
            max(sizes) < 1_400_000,
            f"signal: 单 row group 字节 {sizes}（KB: {[round(s / 1024, 1) for s in sizes]}）",
        )
    else:
        print(
            f"  note {table}: row groups={len(groups)} rows={list(groups['rows'])} "
            f"bytes={[int(b) for b in groups['bytes']]}"
        )

# ---------------------------------------------------------------------------
# 4. 体积
# ---------------------------------------------------------------------------
print("\n== 4. signal 体积 ==")
of = our_file("signal")
if of.exists():
    n_points = int(con.sql(f"SELECT count(*) FROM read_parquet('{of.as_posix()}')").fetchone()[0])
    size = of.stat().st_size
    bpp = size / n_points if n_points else float("nan")
    check(
        bpp <= MAX_BYTES_PER_POINT,
        f"signal: {n_points} 点 / {size} 字节 = {bpp:.4f} B/点（上限 {MAX_BYTES_PER_POINT}）",
    )
    # row group 级：1 分钟窗口要解压多少
    md = con.sql(f"SELECT * FROM parquet_metadata('{of.as_posix()}')").df()
    g = md[(md["row_group_id"] == 0) & (md["path_in_schema"] == "adc")]
    if len(g):
        notes.append(f"signal RG0 的 adc chunk 压缩后 {int(g['row_group_bytes'].iloc[0])} 字节")

print("\n== 5. §8 暂 NULL 列 ==")
for table, cols in MUST_BE_NULL.items():
    if not cols:
        continue
    of = our_file(table)
    if not of.exists():
        continue
    present = {c for c, _ in describe(of)}
    missing = [c for c in cols if c not in present]
    check(not missing, f"{table}: 契约里的 NULL 列都存在（缺 {missing}）")
    exprs = ", ".join(f'count("{c}") AS c{i}' for i, c in enumerate(cols))
    row = con.sql(f"SELECT {exprs} FROM read_parquet('{of.as_posix()}')").fetchone()
    nonzero = {c: int(n) for c, n in zip(cols, row) if n}
    check(not nonzero, f"{table}: {len(cols)} 个契约 NULL 列整列为 NULL（有值: {nonzero}）")

print("\n== 备注 ==")
for n in notes:
    print(" -", n)

print()
if failures:
    print(f"FAILED ({len(failures)}):")
    for f in failures:
        print(" -", f)
    sys.exit(1)
print("PASS: schema / 编码 / row group / 体积 全部符合契约")
