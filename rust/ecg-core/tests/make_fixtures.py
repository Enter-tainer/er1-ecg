"""重新生成 `tests/fixtures/` 里的对账 fixture（从真实 `data/` 抽）。

产物
----
* `nn_5min.txt` / `rr_5min_raw.txt` —— 一条记录第 1 个 5 min 窗的 NN / 全部 RR
  （`metrics_reconcile.py` + `reconcile_metrics.py` 用）；
* `nn_hour.txt` —— 第 1 个小时的 NN（长窗口 DFA / TINN 用）；
* `events_head.tsv` —— 前 3 小时逐拍 L1 字段（`tables_e2e.rs` + `compare_tables.py` 用）。

用法：
    .venv\\Scripts\\python.exe rust\\ecg-core\\tests\\make_fixtures.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
import duckdb

ROOT = Path(__file__).resolve().parents[3]
OUT = Path(__file__).resolve().parent / "fixtures"
RID = "R20261017222040"
HOURS = 3

EVENTS = "data/events/record_id=*/part-00000.parquet"


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect()
    con.execute("SET TimeZone='UTC'")

    df = con.execute(
        f"""SELECT epoch_ms(r_peak_ts) AS ts_ms, rr_ms, is_nn, quality,
                   rr_ratio_local, missed_beat_suspect
            FROM read_parquet('{EVENTS}', hive_partitioning=true)
            WHERE record_id='{RID}' ORDER BY r_peak_ts"""
    ).df()
    if df.empty:
        print(f"data/events 里没有 {RID}")
        return 1
    print("events:", len(df), "first ts_ms", int(df['ts_ms'].iloc[0]))

    t0 = int(df["ts_ms"].iloc[0])
    win = df[df["ts_ms"] < t0 + 5 * 60_000]
    hour = df[df["ts_ms"] < t0 + 3_600_000]
    head = df[df["ts_ms"] < t0 + HOURS * 3_600_000]

    def dump(name: str, values) -> None:
        vals = [format(float(v), ".17g") for v in values]
        (OUT / name).write_text("\n".join(vals) + "\n", encoding="utf-8")
        print(f"  {name}: {len(vals)} values")

    dump("rr_5min_raw.txt", win["rr_ms"].to_numpy())
    dump("nn_5min.txt", win.loc[win["is_nn"], "rr_ms"].to_numpy())
    dump("nn_hour.txt", hour.loc[hour["is_nn"], "rr_ms"].to_numpy())

    lines = []
    for r in head.itertuples(index=False):
        lines.append(
            "\t".join(
                [
                    str(int(r.ts_ms)),
                    format(float(r.rr_ms), ".17g"),
                    "1" if r.is_nn else "0",
                    format(float(r.quality), ".17g"),
                    format(float(r.rr_ratio_local), ".17g"),
                    "1" if r.missed_beat_suspect else "0",
                ]
            )
        )
    (OUT / "events_head.tsv").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"  events_head.tsv: {len(lines)} rows, {(OUT / 'events_head.tsv').stat().st_size} bytes")
    print(f"  窗口 n_beats={len(win)} n_hour={len(hour)} n_head={len(head)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
