"""`gen_devdata.py` 的**旁路补充**：在本地 devdata 里塞一夜分期睡眠，用来看睡眠的呈现。

为什么单独一个脚本而不是并进 `gen_devdata.py`：
    那个脚本从仓库根的 `data/`（真实数据湖，gitignored）复制 parquet；本机没有 `data/`、
    也没有部署带 `/api/sleep/nights` 的 Worker 时，就**看不到** #66 的睡眠分期图。
    这里用**合成数据**补一整天（含一夜四期睡眠），让看板在本地就能把
    「分期阶梯图 / 五联图分期底色 / 夜间卡片摘要 / 总睡眠 chip」全部画出来。

它生成什么（都写进 `cf/web/devdata/`，该目录在 `cf/web/.gitignore` 里）：
    catalog.json                                        一整天一条记录（24 h，23:18 起）
    data/metrics/hr_1min/record_id=<RID>/data.parquet    1 min HR（≈1398 行）
    data/metrics/hrv_5min/record_id=<RID>/data.parquet   5 min HRV（≈288 行）
    data/metrics/hourly/record_id=<RID>/data.parquet     小时 HR/呼吸率
    data/metrics/record_summary/record_id=<RID>/data.parquet
    data/metrics/daily/data.parquet                      7 天日表（趋势图有东西可画）
    sleep.json                                           一夜睡眠（#66 契约，见 §3）

列名 / 类型 / R2 键名严格照 `docs/cloud-native-plan.md` §3 与 `cf/web/src/main.ts` 里的 SQL，
所以走的是**真实读数路径**（DuckDB + parquet + `/devdata/` 静态 Range 服务）—— 不是另画一套。

⚠️ 数据是编的：形状对、数值不对，不要拿它当"真实数据验收"。
   真实睡眠数据的验收见 `设计记录（未公开）` §11（部署后做）。

用法（仓库根）：
    uv run python -X utf8 cf/web/scripts/gen_sleep_demo.py
    cd cf/web && pnpm dev            # 或 node node_modules/vite/bin/vite.js
    打开 http://localhost:5173/      # 自动从 /api/records 回退到 devdata
"""
from __future__ import annotations

import json
import math
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "cf" / "web" / "devdata"
RID = "R20261108231800"
LOCAL = datetime(2026, 11, 8, 23, 18)  # 记录起点（本地时间）
DAY = datetime(2026, 11, 9)  # 看板默认选中的「当天」= 醒来那天
SH = timezone(timedelta(hours=8))


def ts(dt: datetime):
    """本地时间 → pyarrow timestamp（**必须先带上 +08:00**）。

    坑：把 naive datetime 交给带 tz 的 pyarrow 类型时，它按 UTC 解释再转换，
    整条时间线会悄悄平移 +8 h（实测：23:18 变成次日 07:18，夜间窗里只剩 9 个 5 min 窗，
    图看起来"数据只有一小段"）。所以这里显式补时区。
    """
    return pa.scalar(dt.replace(tzinfo=SH), type=pa.timestamp("us", tz="Asia/Shanghai"))


def write(key: str, table: pa.Table) -> dict:
    path = OUT / key
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path, compression="snappy")
    names = table.column_names
    tcol = "ts" if "ts" in names else ("hour_ts" if "hour_ts" in names else ("day_ts" if "day_ts" in names else None))
    t0 = t1 = None
    if tcol:
        col = table.column(tcol).to_pylist()
        t0, t1 = col[0], col[-1]
    return {
        "key": key,
        "rows": table.num_rows,
        "bytes": path.stat().st_size,
        "t0": t0.astimezone().isoformat() if t0 else None,
        "t_end": t1.astimezone().isoformat() if t1 else None,
    }


if OUT.exists():
    shutil.rmtree(OUT)
OUT.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------- hr_1min（24 h）
hr_rows = []
t = LOCAL
i = 0
while t < LOCAL + timedelta(hours=24):
    h = i / (24 * 60)
    # 夜里低（~50）、白天高（~68），叠一点慢波动
    base = 50 + 18 * max(0.0, math.sin((h - 0.10) * math.pi)) + 3.5 * math.sin(i / 37)
    hr_rows.append(
        {
            "ts": ts(t),
            "mean_hr": round(base, 1),
            "min_hr": round(base - 2.5, 1),
            "max_hr": round(base + 3.0, 1),
            "hr_p05": round(base - 2, 1),
            "hr_p95": round(base + 2.5, 1),
        }
    )
    t += timedelta(minutes=1)
    i += 1
hr_file = write(f"data/metrics/hr_1min/record_id={RID}/data.parquet", pa.Table.from_pylist(hr_rows))

# ---------------------------------------------------------------- hrv_5min
# 刻意让 mean_hr 全程低于日表的 rest_hr_gate（70）：demo 想让人看清"过门"的实线，
# 不是一片空心圈（未过门是真实功能，但在这个合成场景里没有信息量）。
hrv_rows = []
t = LOCAL
i = 0
while t < LOCAL + timedelta(hours=24):
    h = i / (24 * 12)
    hrv_rows.append(
        {
            "ts": ts(t),
            "n_nn": 240 + (i % 7),
            "mean_hr": round(50 + 6 * max(0.0, math.sin((h - 0.10) * math.pi)), 1),
            "sdnn": round(95 + 15 * math.sin(i / 9), 1),
            "rmssd": round(82 + 24 * math.sin(i / 11 + 1), 1),
            "dfa_a1": round(0.92 + 0.07 * math.cos(i / 13), 3),
            "dc_ms": round(26 + 3 * math.sin(i / 17), 1),
            "ac_ms": round(19 + 2 * math.cos(i / 19), 1),
            "usable": True,
        }
    )
    t += timedelta(minutes=5)
    i += 1
hrv_file = write(f"data/metrics/hrv_5min/record_id={RID}/data.parquet", pa.Table.from_pylist(hrv_rows))

# ---------------------------------------------------------------- hourly
hourly_rows = []
t = LOCAL.replace(minute=0, second=0, microsecond=0)
while t < LOCAL + timedelta(hours=24):
    hq = (t.hour + 1) / 24
    hourly_rows.append(
        {
            "hour_ts": ts(t),
            "mean_hr": round(52 + 16 * max(0.0, math.sin((hq - 0.10) * math.pi)), 1),
            "min_hr": round(46 + 14 * max(0.0, math.sin((hq - 0.10) * math.pi)), 1),
            "max_hr": round(62 + 22 * max(0.0, math.sin((hq - 0.10) * math.pi)), 1),
            "rsp_bpm": round(14.2 + 1.4 * math.sin(t.hour / 3), 1),
        }
    )
    t += timedelta(hours=1)
hourly_file = write(f"data/metrics/hourly/record_id={RID}/data.parquet", pa.Table.from_pylist(hourly_rows))

# ---------------------------------------------------------------- daily（7 天，趋势图有东西可画）
daily_rows = []
for back in range(6, -1, -1):
    d = (DAY - timedelta(days=back)).replace(hour=0, minute=0, second=0, microsecond=0)
    jitter = math.sin(back * 1.7)
    daily_rows.append(
        {
            "day_ts": ts(d),
            "coverage_min": 1440 if back == 0 else 1380 + int(40 * jitter),
            "coverage_pct": 100.0 if back == 0 else round(95 + 4 * jitter, 1),
            "mean_hr": round(62 + 2.5 * jitter, 1),
            "night_hr_clock": round(52 + 1.8 * jitter, 1),
            "rest_hr": round(51 + 1.5 * jitter, 1),
            # 静息门 = 70：让 demo 里的 5 min 窗都能过门（见 hrv 那段注释）
            "rest_hr_gate": round(70 + 1.2 * jitter, 1),
            "rmssd": round(86 + 6 * jitter, 1),
            "sdnn": round(98 + 7 * jitter, 1),
            "dfa_a1": round(0.93 + 0.03 * jitter, 3),
            "rest_rmssd": round(96 + 5 * jitter, 1),
            "rest_sdnn": round(104 + 6 * jitter, 1),
            "rsp_bpm_median": round(14.3 + 0.6 * jitter, 1),
        }
    )
daily_file = write("data/metrics/daily/data.parquet", pa.Table.from_pylist(daily_rows))
daily_file.update(layer="metrics", tbl="daily")

# ---------------------------------------------------------------- record_summary
summary_file = write(
    f"data/metrics/record_summary/record_id={RID}/data.parquet",
    pa.Table.from_pylist(
        [
            {
                "t0": ts(LOCAL),
                "t_end": ts(LOCAL + timedelta(hours=24)),
                "duration_h": 24.0,
                "n_beats": 92_000,
                "n_nn": 88_500,
                "nn_pct": 96.2,
                "mean_sqi": 0.82,
                "mean_hr": 60.4,
                "min_hr": 46.0,
                "max_hr": 129.0,
                "formula_version": "rus1.0",
            }
        ]
    ),
)


# ---------------------------------------------------------------- sleep.json（#66 契约 §3）
def _seg(k: int, a: datetime, b: datetime) -> list[int]:
    return [k, int(a.timestamp()), int(b.timestamp())]


bed_start = LOCAL + timedelta(minutes=13)  # 23:31 上床
bed_end = LOCAL + timedelta(hours=8, minutes=31)  # 07:49 离床
segs: list[list[int]] = [_seg(0, bed_start, bed_end)]
cur = LOCAL + timedelta(minutes=26)  # 23:44 入睡
end = LOCAL + timedelta(hours=7, minutes=50)  # 07:08 最后醒来
cycle = [(3, 22), (4, 26), (3, 11), (5, 17), (2, 4)]
i = 0
while cur < end:
    k, minutes = cycle[i % len(cycle)]
    nxt = min(cur + timedelta(minutes=minutes + (i % 3) * 3), end)
    segs.append(_seg(k, cur, nxt))
    cur = nxt
    i += 1
segs.sort(key=lambda s: s[1])


def union(kinds: list[int]) -> int:
    iv = sorted((s[1], s[2]) for s in segs if s[0] in kinds)
    total = 0
    a = b = -1
    for x, y in iv:
        if x > b:
            if b > a:
                total += b - a
            a, b = x, y
        else:
            b = max(b, y)
    if b > a:
        total += b - a
    return total


asleep = union([1, 3, 4, 5])
sleep_night = {
    "night": DAY.strftime("%Y-%m-%d"),
    "inBedStart": bed_start.astimezone().isoformat(),
    "inBedEnd": bed_end.astimezone().isoformat(),
    "sleepStart": datetime.fromtimestamp(segs[1][1], SH).isoformat(),
    "sleepEnd": datetime.fromtimestamp(segs[-1][2], SH).isoformat(),
    "tstMin": round(asleep / 60),
    "wasoMin": round(union([2]) / 60),
    "efficiency": round(asleep / (bed_end - bed_start).total_seconds(), 3),
    "deepMin": round(union([4]) / 60),
    "coreMin": round(union([3]) / 60),
    "remMin": round(union([5]) / 60),
    "unspecifiedMin": 0,
    "awakeMin": round(union([2]) / 60),
    "staged": True,
    "source": "com.apple.health.7F4F3C2A-1111-2222-3333-444455556666",
    "sourceName": "Apple Watch",
    "segments": segs,
    "tz": "Asia/Shanghai",
}
(OUT / "sleep.json").write_text(json.dumps({"nights": [sleep_night]}, ensure_ascii=False), encoding="utf-8")

# ---------------------------------------------------------------- catalog.json
catalog = {
    "records": [
        {
            "record_id": RID,
            "t0": LOCAL.astimezone().isoformat(),
            "t_end": (LOCAL + timedelta(hours=24)).astimezone().isoformat(),
            "n_samples": 10_800_000,
            "duration_h": 24.0,
            "n_valid": 10_800_000,
            "valid_pct": 99.9,
            "n_rr": 92_000,
            "n_nn": 88_500,
            "mean_sqi": 0.82,
            "mean_hr": 60.4,
            "min_hr": 46.0,
            "max_hr": 129.0,
            "signal_version": None,
            "events_version": None,
            "metrics_version": "rus1.0",
            "source": "file",
            "published_at": 0,
            "files": [
                {**hr_file, "layer": "metrics", "tbl": "hr_1min", "version": "rus1.0"},
                {**hrv_file, "layer": "metrics", "tbl": "hrv_5min", "version": "rus1.0"},
                {**hourly_file, "layer": "metrics", "tbl": "hourly", "version": "rus1.0"},
                {**summary_file, "layer": "metrics", "tbl": "record_summary", "version": "rus1.0"},
            ],
        }
    ],
    "files": [daily_file],
    "count": 1,
    "limit": 500,
    "offset": 0,
    "source": "devdata",
    "generated_at": "2026-11-09",
}
(OUT / "catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, indent=1), encoding="utf-8")

total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
print(f"devdata -> {OUT}")
print(f"  records=1  parquet={len(list(OUT.rglob('*.parquet')))}  bytes={total / 1024:.0f} KB")
print(
    f"  night={sleep_night['night']} tst={sleep_night['tstMin']}min "
    f"deep={sleep_night['deepMin']} rem={sleep_night['remMin']} segs={len(segs)}"
)
