"""把真实一天的 daily 输入 + Python 参考输出导出成 JSON，供 Rust 对拍。

只在本地跑，不进 CI（数据在 .gitignore 里）：

    python scripts/dev/daily_oracle.py --repo C:/Users/<you>/Desktop/proj/lepu --day 2026-11-08
    python scripts/dev/daily_oracle.py --repo ... --all

输出：<repo>/.tmp/daily-oracle/day-YYYY-MM-DD.json

Rust 测试（tests/daily_oracle.rs）读 `DAILY_ORACLE_DIR`，逐列比。Python 的
`build_daily.py` 是唯一参考口径；Rust 是运行时 source of truth。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import date
from pathlib import Path

import pandas as pd


def _jsonable(v):
    if v is None:
        return None
    if isinstance(v, (bool,)):
        return int(v)
    if isinstance(v, (int,)):
        return int(v)
    if isinstance(v, float):
        return None if not math.isfinite(v) else float(v)
    if isinstance(v, pd.Timestamp):
        return v.isoformat()
    if v is pd.NaT:
        return None
    if hasattr(v, "item"):
        try:
            return _jsonable(v.item())
        except Exception:
            pass
    if isinstance(v, str):
        return v
    # numpy datetime64 等
    return str(v)


def _floats(arr):
    return [None if not math.isfinite(float(v)) else float(v) for v in arr]


def _ints(arr):
    return [int(v) for v in arr]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[3],
                    help="主仓根目录（含 data/）；worktree 里跑默认会指到主仓")
    ap.add_argument("--day", action="append", help="只导出某天，可重复")
    ap.add_argument("--all", action="store_true", help="导出全部有数据的日")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args(argv)

    repo = args.repo.resolve()
    sys.path.insert(0, str(repo / "nk2" / "pipeline"))
    import build_daily as BD  # noqa: E402

    out_dir = args.out or (repo / ".tmp" / "daily-oracle")
    out_dir.mkdir(parents=True, exist_ok=True)

    con = BD._con()
    try:
        data = BD.load_all(con)
    finally:
        con.close()

    ev = data["ev"]
    hrv = data["hrv"]
    hourly = data["hourly"]
    hr1 = data["hr1"]
    gate, ref = BD.personal_hr_gate(hr1)
    print(f"gate={gate:.3f} ref={ref} days={len(ev['local_day'].unique())}")

    all_days = sorted(str(d) for d in ev["local_day"].unique())
    want = all_days if args.all or not args.day else [str(d) for d in args.day]
    unknown = [d for d in want if d not in all_days]
    if unknown:
        raise SystemExit(f"没有这些日: {unknown}")

    # 全历史 1min HR：Rust 用同一份算静息门，保证和 Python 输入一致。
    hr1_ms = ((hr1["ts"] - pd.Timestamp("1970-01-01", tz="UTC"))
              // pd.Timedelta(1, "ms")).to_numpy(dtype="int64")
    hr1_hr = hr1["mean_hr"].to_numpy(dtype=float)

    for day_s in want:
        d = ev[ev["local_day"] == date.fromisoformat(day_s)].copy()
        if d.empty:
            continue
        # 浏览器按“与当天相交的记录”拉**全量 events**（不是只截 00:00–24:00），
        # 这样每条记录的 5 min 窗在日边界处仍然完整。Python daily 也是这么算的。
        rec_ids = set(d["record_id"].tolist())
        d = ev[ev["record_id"].isin(rec_ids)].copy().sort_values("r_peak_ts")
        rids = list(dict.fromkeys(d["record_id"].tolist()))
        rid_idx = {r: i for i, r in enumerate(rids)}
        ts_ms = ((d["r_peak_ts"] - pd.Timestamp("1970-01-01", tz="UTC"))
                 // pd.Timedelta(1, "ms")).to_numpy(dtype="int64")
        cls = d["ectopic_class"].to_numpy(dtype=object) if "ectopic_class" in d else [None] * len(d)
        ect = [1 if x == "PVC_like" else 2 if x == "PAC_like" else 0 for x in cls]
        missed = (d["missed_beat_suspect"].fillna(False).to_numpy(dtype=bool)
                  if "missed_beat_suspect" in d else [False] * len(d))
        quality = d["quality"].fillna(0.0).to_numpy(dtype=float)
        is_nn = d["is_nn"].fillna(False).to_numpy(dtype=bool)
        rr = d["rr_ms"].to_numpy(dtype=float)

        ho = hourly[hourly["record_id"].isin(rec_ids)].copy()
        ho = ho.sort_values("hour_ts")
        ho_ms = ((ho["hour_ts"] - pd.Timestamp("1970-01-01", tz="UTC"))
                 // pd.Timedelta(1, "ms")).to_numpy(dtype="int64")
        rsp = ho["rsp_bpm"].to_numpy(dtype=float)

        rec = BD.build_day(date.fromisoformat(day_s), ev, hrv, hourly, hr1,
                           hr_gate=gate, hr_ref=ref)
        expected = {str(k): _jsonable(v) for k, v in rec.items()}

        payload = {
            "day": day_s,
            "gate": gate,
            "gate_ref": ref,
            "rids": rids,
            "events": {
                "t_ms": _ints(ts_ms),
                "rr_ms": _floats(rr),
                "is_nn": _ints(is_nn),
                "quality": _floats(quality),
                "ectopic": ect,
                "missed": _ints(missed),
                "record_idx": _ints([rid_idx[str(r)] for r in d["record_id"].tolist()]),
            },
            "hourly": {
                "t_ms": _ints(ho_ms),
                "rsp": _floats(rsp),
            },
            "hr1": {
                "t_ms": _ints(hr1_ms),
                "mean_hr": _floats(hr1_hr),
            },
            "expected": expected,
        }
        dest = out_dir / f"day-{day_s}.json"
        dest.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        # 同时写一份无依赖 TSV，Rust 测试不用引入 serde_json。
        tsv = out_dir / f"day-{day_s}.tsv"
        with tsv.open("w", encoding="utf-8", newline="\n") as f:
            f.write(f"META\t{day_s}\t{gate!r}\t{ref!r}\t{'|'.join(rids)}\n")
            for i in range(len(d)):
                f.write("E\t%.0f\t%s\t%d\t%.9g\t%d\t%d\t%d\n" % (
                    ts_ms[i], "nan" if not math.isfinite(rr[i]) else repr(float(rr[i])),
                    int(is_nn[i]), float(quality[i]), ect[i], int(missed[i]),
                    int(rid_idx[str(d["record_id"].iloc[i])]),
                ))
            for i in range(len(ho)):
                row = ho.iloc[i]
                f.write("H\t%.0f\t%s\t%d\t%d\t%d\t%s\n" % (
                    ho_ms[i],
                    "nan" if not math.isfinite(rsp[i]) else repr(float(rsp[i])),
                    int(row["pause_count_gt2s"]) if pd.notna(row["pause_count_gt2s"]) else 0,
                    int(row["pause_count_gt3s"]) if pd.notna(row["pause_count_gt3s"]) else 0,
                    int(row["ectopic_count"]) if pd.notna(row["ectopic_count"]) else 0,
                    "nan" if pd.isna(row["tachycardia_burden_pct"])
                    else repr(float(row["tachycardia_burden_pct"])),
                ))
            for i in range(len(hr1_ms)):
                f.write("R\t%d\t%s\n" % (
                    int(hr1_ms[i]), "nan" if not math.isfinite(hr1_hr[i]) else repr(float(hr1_hr[i])),
                ))
            for k, v in expected.items():
                if v is None:
                    f.write(f"X\t{k}\tnull\n")
                elif isinstance(v, str):
                    f.write(f"X\t{k}\t{v}\n")
                else:
                    f.write(f"X\t{k}\t{v!r}\n")
        print(f"        -> {tsv.name} ({tsv.stat().st_size/1e6:.2f} MB)")
        print(f"{day_s}: {len(d)} beats, {len(ho)} hourly -> {dest} ({dest.stat().st_size/1e6:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
