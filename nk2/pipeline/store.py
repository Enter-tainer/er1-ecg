"""多记录存取的小工具：按 `record_id` 合并写 parquet、选记录、按记录分目录。

为什么需要
----------
流水线最初是**单记录**的：`samples.parquet` 每次整表覆盖。加入第二条记录时，
那样会把上一条记录冲掉；窗口缓存与图片也会互相覆盖（window_id 从 0 重新开始）。
本模块把"多记录"这件事收在一处：

* :func:`merge_write` —— 写入时按 `record_id` 替换旧行，其余记录保留（同记录重复跑幂等）；
* :func:`list_records` / :func:`pick_record` —— 从 `records.parquet` 选记录，**没指定且有歧义就报错**，
  绝不默默挑第一条；
* :func:`cache_dir` / :func:`fig_dir` / :func:`csv_dir` —— 一律按记录分目录。

注意：`merge_write` 是 O(全表) 重写（本数据集几条记录、每条几十 MB，完全够用）。
记录数上去以后应改成"每记录一个 parquet + DuckDB union_by_name"。
"""
from __future__ import annotations

from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq


def merge_write(tbl: pa.Table, path: Path, rec_id: str) -> None:
    """把本记录的表合并进 `path`；同 `record_id` 的旧行被替换。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        old = pq.read_table(path)
        if "record_id" in old.column_names:
            old = old.filter(pa.compute.not_equal(old["record_id"], rec_id))
        # 统一到新表 schema（列顺序/类型），避免多次写入后 schema 漂移
        common = [c for c in tbl.column_names if c in old.column_names]
        old = old.select(common).cast(tbl.select(common).schema)
        missing = [c for c in tbl.column_names if c not in common]
        if missing:                       # 旧表缺列 ⇒ 补 NULL
            for c in missing:
                old = old.append_column(c, pa.nulls(old.num_rows, tbl.schema.field(c).type))
            old = old.select(tbl.column_names)
        tbl = pa.concat_tables([old, tbl])
    pq.write_table(tbl, path, compression="zstd", row_group_size=262144)


def list_records(parquet_dir: Path) -> pd.DataFrame:
    """从 `records.parquet` 读记录清单（按开始时间排序）。"""
    return (pq.read_table(parquet_dir / "records.parquet").to_pandas()
            .sort_values("t0_local").reset_index(drop=True))


def pick_record(parquet_dir: Path, record_id: str | None = None) -> str:
    """选一条记录：显式给定就用它；没给且只有 1 条就用它；否则报错列出候选。"""
    recs = list_records(parquet_dir)
    ids = recs["record_id"].tolist()
    if record_id:
        if record_id not in ids:
            raise SystemExit(f"record_id={record_id} 不存在。已有：{ids}")
        return record_id
    if len(ids) == 1:
        return ids[0]
    info = "\n".join(
        f"  {r.record_id}  {r.t0_local}  {r.duration_s / 3600:.2f} h  {r.n_valid_samples:,} 点"
        for r in recs.itertuples())
    raise SystemExit(f"库里有 {len(ids)} 条记录，请用 --record 指定一条：\n{info}")


# --- 按记录分目录（避免不同记录的图/CSV 互相覆盖）-------------------------
def cache_dir(root: Path, rec_id: str) -> Path:
    return root / "nk2" / "out" / "nk2" / "windows" / rec_id


def fig_dir(root: Path, rec_id: str) -> Path:
    return root / "nk2" / "fig" / rec_id


def csv_dir(root: Path, rec_id: str) -> Path:
    return root / "nk2" / "metrics" / rec_id
