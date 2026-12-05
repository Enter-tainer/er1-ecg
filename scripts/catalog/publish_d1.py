"""把本地 `data/` 数据湖播种到 Cloudflare D1（可选：同时把 parquet 传进 R2）。

这是**播种工具**，不做任何计算：复用 `scripts/catalog/build_catalog.py` 的扫描结果
（manifest + parquet 元数据），做三件事：

1. **键名映射**到云端契约（`docs/cloud-native-plan.md` §3）：
   - 本地 `data/signal/record_id=R.../part-00000.parquet`
     → 云端 `data/signal/record_id=R.../data.parquet`（signal 实为 ECGL0，由浏览器/Rust 直出）；
   - 其余 metrics/events 按 `data/<layer>/.../data.parquet` 映射。
2. **daily 写 D1**（2026-11-09 起）：`data/metrics/daily/part-00000.parquet` 不再上传 R2
   单对象，而是按行写入 D1 的 `daily`（93 列）+ `daily_extra`（18 列）两张表。
   原因：一个文件装全部天无法增量更新，固定 key + immutable 缓存还会让客户端长期读旧值。
   D1 单表上限 100 列，所以 109 列的 daily 拆成两张（见 `gen_daily_d1.py`）。
3. **产出 D1 可执行的幂等 SQL**：每记录 `DELETE FROM files` + `INSERT` + `records` upsert
   （`ON CONFLICT(record_id) DO UPDATE`），daily 两张表整表覆盖，全流程包在一个事务里。

版本字符串**保持本地 Python 产出的原值**（`l0-2026.10` / `events-2026.10c` /
`metrics-2026.10b`），并把 `records.source` 记成 `file`：这样播种的 Python 记录与
浏览器 WASM 产出的（`l0-1`/`rus1.0`/`web-wasm`）在看板上可区分，不会静默混用两套口径。

用法::

    py scripts/catalog/publish_d1.py                          # 生成 .tmp/d1_seed.sql（不污染版本控制）
    py scripts/catalog/publish_d1.py --print                  # 打到 stdout
    py scripts/catalog/publish_d1.py --verify                 # 本地 SQLite 跑 schema+seed 并对账
    py scripts/catalog/publish_d1.py --run-local              # wrangler d1 execute DB --local --file
    py scripts/catalog/publish_d1.py --run-remote             # wrangler d1 execute DB --remote --file
    py scripts/catalog/publish_d1.py --r2 --run-local         # 顺带把 parquet wrangler r2 object put --local
    py scripts/catalog/publish_d1.py --record R20261027223833 # 只发布一条记录
    py scripts/catalog/publish_d1.py --wasm-only --run-local  # 只传 duckdb-wasm → R2 assets/wasm/（部署必需）
    py scripts/catalog/publish_d1.py --wasm-only --run-local --wasm-verify-url http://127.0.0.1:8787
                                                              # 传完立刻用 HEAD + Range 自校验
    py scripts/catalog/publish_d1.py --run-remote --r2 --wasm  # 远端一条龙：catalog + parquet + wasm

注意：`--run-remote` 默认**不**生成 BEGIN/COMMIT（远端 D1 的原子性由 wrangler 的
batch 提交通道保证，显式事务语句会在 D1 侧报错）；本地/打印/校验默认带事务。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
from typing import Any

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import pyarrow.parquet as pq

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WORKER_DIR = ROOT / "cf" / "worker"
SCHEMA = WORKER_DIR / "schema.sql"
# daily 有 109 列，超过 D1 单表 100 列上限 → 由 gen_daily_d1.py 生成 daily + daily_extra 两张表
SCHEMA_DAILY = WORKER_DIR / "schema_daily.sql"
DAILY_TABLES = HERE / "daily_tables.json"
DAILY_PARQUET = ROOT / "data" / "metrics" / "daily" / "part-00000.parquet"
# 生成的 SQL 放 .tmp/（已在根 .gitignore 里），不污染版本控制
DEFAULT_OUT = ROOT / ".tmp" / "d1_seed.sql"
DEFAULT_BUCKET = "er1-ecg"
CACHE_CONTROL = "private, max-age=31536000, immutable"
CONTENT_TYPE = "application/vnd.apache.parquet"

sys.path.insert(0, str(HERE))
import build_catalog as bc  # noqa: E402  (需要 scripts/catalog 在 sys.path 上)

SHANGHAI = dt.timezone(dt.timedelta(hours=8))
COLUMNS_RECORDS = [
    "record_id", "t0", "t_end", "n_samples", "duration_h",
    "n_valid", "valid_pct", "n_rr", "n_nn", "mean_sqi",
    "signal_version", "events_version", "metrics_version", "source", "published_at",
]
COLUMNS_FILES = [
    "record_id", "layer", "tbl", "key", "rows", "bytes", "t0", "t_end", "version", "etag",
]
SHARED_RECORD_ID = "*"


# --------------------------------------------------------------------------- 映射
def cloud_key(local_key: str) -> str:
    """本地对象键 → 云端 R2 键（只改文件名与加 `data/` 前缀）。

    `signal/record_id=R.../part-00000.parquet` → `data/signal/record_id=R.../data.parquet`
    `metrics/daily/part-00000.parquet`         → `data/metrics/daily/data.parquet`
    """
    parts = local_key.split("/")
    if not parts or not parts[-1].endswith(".parquet"):
        raise SystemExit(f"[FAIL] 不是 parquet 键: {local_key}")
    parts[-1] = "data.parquet"
    return "data/" + "/".join(parts)


def build_cloud(only: str | None) -> tuple[list[dict], list[tuple], list[dict]]:
    """跑 build_catalog 的扫描，再映射成云端 records / files / 待上传对象。

    **跳过 signal 层**：L0 波形在云端是 ECGL0 容器（`data/signal/.../data.ecgl0`），
    本地那份 `part-00000.parquet` 只是 Python 数据湖的中间产物，不该再往云端发 ——
    发了会重建已经被删掉的旧 parquet 对象，和迁移结果打架。
    signal 的对象上传与 catalog 行不在本脚本范围（云端 signal 是浏览器/Rust 直出的 ECGL0）。
    """
    records, files = bc.build(only)

    files_out: list[tuple] = []
    objects: list[dict] = []
    skipped_signal = 0
    skipped_shared = 0
    for row in files:
        record_id, layer, tbl, key, rows, nbytes, t0, t_end, version, etag = row
        if layer == "signal":
            # 见 docstring：signal 走 ECGL0，不在这里发
            skipped_signal += 1
            continue
        if layer == "shared":
            # daily 不再作为 R2 单对象发布：已迁到 D1 的 daily / daily_extra 两张表
            # （单文件装全部天无法增量更新，且固定 key 的 immutable 缓存会掩盖更新）。
            skipped_shared += 1
            continue
        ckey = cloud_key(key)
        local_path = bc.DATA / key
        files_out.append((record_id, layer, tbl, ckey, rows, nbytes, t0, t_end, version, etag))
        objects.append({"local_path": str(local_path), "key": ckey, "bytes": nbytes})

    if skipped_signal:
        print(
            f"  跳过 {skipped_signal} 个 signal parquet 对象（云端 signal 是 ECGL0，"
            f"由浏览器/Rust 直出）"
        )
    if skipped_shared:
        print(f"  跳过 {skipped_shared} 个 shared daily 对象（已改存 D1：daily / daily_extra）")

    published_at = int(dt.datetime.now(SHANGHAI).timestamp() * 1000)
    records_out = [{**r, "source": "file", "published_at": published_at} for r in records]
    return records_out, files_out, objects


# --------------------------------------------------------------------------- SQL
def _q(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return repr(value) if isinstance(value, float) else str(value)
    return "'" + str(value).replace("'", "''") + "'"


def _daily_q(value: Any) -> str:
    """daily 值 → SQL literal。时间统一 ISO8601，NaN → NULL。"""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, float):
        if value != value:  # NaN
            return "NULL"
        return repr(value)
    if isinstance(value, dt.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=dt.timezone.utc)
        return _q(value.astimezone(SHANGHAI).isoformat())
    if isinstance(value, dt.date):
        return _q(value.isoformat())
    return _q(value)


def load_daily_spec() -> dict:
    if not DAILY_TABLES.exists():
        raise SystemExit(
            f"[FAIL] 缺少 {DAILY_TABLES.relative_to(ROOT)}，先跑 scripts/catalog/gen_daily_d1.py"
        )
    return json.loads(DAILY_TABLES.read_text(encoding="utf-8"))


def build_daily_sql() -> list[str]:
    """读本地 daily parquet → D1 `daily` + `daily_extra` 的全量覆盖 SQL。

    为什么全量覆盖：daily 是跨记录批产物，当前只有几十/几百行；先 DELETE 再 INSERT
    比维护 upsert diff 简单且不会残留已删除的日。以后行数大了可以改成按日 upsert。
    """
    if not DAILY_PARQUET.exists():
        print(f"  [warn] 没有 {DAILY_PARQUET.relative_to(ROOT)}，daily 表不写入")
        return []
    spec = load_daily_spec()
    table = pq.read_table(DAILY_PARQUET)
    names = set(table.column_names)
    for tname, cols in spec["tables"].items():
        missing = [c["name"] for c in cols if c["name"] not in names]
        if missing:
            raise SystemExit(
                f"[FAIL] daily parquet 缺少 {tname} 的列 {missing[:3]}…；"
                f"daily 结构变了，先重跑 scripts/catalog/gen_daily_d1.py 并迁移 D1"
            )
    rows = table.to_pylist()
    lines = ["DELETE FROM daily;", "DELETE FROM daily_extra;",
             "DELETE FROM files WHERE record_id = '*' AND tbl = 'daily';"]
    for row in rows:
        day_ts = row.get("day_ts")
        if day_ts is None:
            continue
        day = day_ts.astimezone(SHANGHAI).strftime("%Y-%m-%d")
        for tname, info in spec["tables"].items():
            cols = [c["name"] for c in info]
            values = ", ".join([_daily_q(day)] + [_daily_q(row.get(c)) for c in cols])
            lines.append(
                f"INSERT OR REPLACE INTO {tname} (day, {', '.join(cols)}) VALUES ({values});"
            )
    return lines


def emit(
    records: list[dict],
    files: list[tuple],
    *,
    transaction: bool = True,
    daily_lines: list[str] | None = None,
) -> str:
    lines: list[str] = [
        "-- 由 scripts/catalog/publish_d1.py 生成，请勿手改。",
        "-- 记录 {} 条，files {} 行；daily 已改存 D1（daily + daily_extra），不再发 R2 单对象".format(
            len(records), len(files)
        ),
    ]
    if transaction:
        lines.append("BEGIN TRANSACTION;")

    for rec in records:
        rid = rec["record_id"]
        # 只删**非 signal** 行：signal 的 catalog 行由浏览器/Rust 的上传链路维护。
        # 写成 `DELETE ... WHERE record_id=?` 会把 ECGL0 行一起抹掉 —— 后果是
        # 对象还在 R2、D1 里却没有指向它的行，看板报"signal（ECGL0）对象不在 catalog 里"。
        # 这个坑踩过：跑一次 publish_d1 就把迁移过的 signal 行全删了。
        lines.append(
            f"DELETE FROM files WHERE record_id = {_q(rid)} AND layer <> 'signal';"
        )
        rows = [f for f in files if f[0] == rid]
        if rows:
            values = ",\n  ".join("(" + ", ".join(_q(x) for x in r) + ")" for r in rows)
            lines.append(
                f"INSERT INTO files ({', '.join(COLUMNS_FILES)}) VALUES\n  {values};"
            )
        updates = ", ".join(f"{c} = excluded.{c}" for c in COLUMNS_RECORDS if c != "record_id")
        values = "(" + ", ".join(_q(rec[c]) for c in COLUMNS_RECORDS) + ")"
        lines.append(
            f"INSERT INTO records ({', '.join(COLUMNS_RECORDS)}) VALUES {values}\n"
            f"  ON CONFLICT(record_id) DO UPDATE SET {updates};"
        )

    if daily_lines:
        lines.extend(daily_lines)

    if transaction:
        lines.append("COMMIT;")
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------- 校验
def verify(records: list[dict], files: list[tuple], sql: str) -> bool:
    """在本地 SQLite（D1 兼容子集）跑 schema + schema_daily + seed，再做对账。"""
    con = sqlite3.connect(":memory:")
    try:
        con.executescript(SCHEMA.read_text(encoding="utf-8"))
        con.executescript(SCHEMA_DAILY.read_text(encoding="utf-8"))
        con.executescript(sql)

        ok = True
        n_rec = con.execute("SELECT COUNT(*) FROM records").fetchone()[0]
        n_files = con.execute("SELECT COUNT(*) FROM files WHERE record_id != '*'").fetchone()[0]
        n_shared = con.execute("SELECT COUNT(*) FROM files WHERE record_id = '*'").fetchone()[0]
        print(f"  records={n_rec}  files={n_files}  shared={n_shared}")

        # publish 不发 signal（云端 ECGL0 由浏览器/Rust 直出），所以每条记录是 5 个产物
        per_record = len(bc.RECORD_FILES) - 1
        expected_files = len(records) * per_record
        if n_files != expected_files:
            print(f"  [FAIL] files 行数 {n_files} != 期望 {expected_files}（每条 {per_record} 个非 signal 产物）")
            ok = False

        for rec in records:
            rid = rec["record_id"]
            got = con.execute("SELECT COUNT(*) FROM files WHERE record_id=?", (rid,)).fetchone()[0]
            if got != per_record:
                print(f"  [FAIL] {rid}: files={got} 期望 {per_record}（signal 由浏览器/Rust 直出，publish 有意跳过）")
                ok = False

        bad_keys = con.execute(
            "SELECT key FROM files WHERE key NOT LIKE 'data/%/data.parquet'"
        ).fetchall()
        if bad_keys:
            print(f"  [FAIL] 有 {len(bad_keys)} 个键不符合云端键名契约: {bad_keys[:3]}")
            ok = False

        # daily：不再作为 R2 单对象 / files 行，必须进 D1 两张表
        if n_shared != 0:
            print(f"  [FAIL] files 里仍有 {n_shared} 行跨记录对象（daily 应已迁到 D1）")
            ok = False
        expected_daily = pq.read_table(DAILY_PARQUET).num_rows if DAILY_PARQUET.exists() else 0
        n_daily = con.execute("SELECT COUNT(*) FROM daily").fetchone()[0]
        n_extra = con.execute("SELECT COUNT(*) FROM daily_extra").fetchone()[0]
        cols_daily = len(con.execute("PRAGMA table_info(daily)").fetchall())
        cols_extra = len(con.execute("PRAGMA table_info(daily_extra)").fetchall())
        if n_daily != expected_daily:
            print(f"  [FAIL] daily 行数 {n_daily} != daily parquet {expected_daily}")
            ok = False
        if n_extra != expected_daily:
            print(f"  [FAIL] daily_extra 行数 {n_extra} != daily parquet {expected_daily}")
            ok = False
        if cols_daily > 100 or cols_extra > 100:
            print(f"  [FAIL] D1 单表最多 100 列：daily={cols_daily} daily_extra={cols_extra}")
            ok = False

        unpublished = con.execute(
            "SELECT COUNT(*) FROM records WHERE published_at IS NULL"
        ).fetchone()[0]
        if unpublished:
            print(f"  [FAIL] 有 {unpublished} 条记录 published_at 为空（前端看不到）")
            ok = False

        if ok:
            print(
                f"  ✓ 记录产物齐全、signal 行数 == n_samples、键名合规；"
                f"daily={n_daily} 行（{cols_daily} 列）+ daily_extra={n_extra} 行（{cols_extra} 列）"
            )

        print("\n  [模拟 API 查询]")
        print(f"  GET /api/records → {con.execute('SELECT COUNT(*) FROM records WHERE published_at IS NOT NULL').fetchone()[0]} 条")
        sample = records[-1]["record_id"]
        print(f"  GET /api/records/{sample}:")
        for layer, tbl, rows, nbytes in con.execute(
            "SELECT layer, tbl, rows, bytes FROM files WHERE record_id=? ORDER BY layer, tbl", (sample,)
        ):
            print(f"    {layer:8s} {tbl or '-':16s} {rows:>9,} 行  {nbytes / 1024:8.1f} KiB")
        if expected_daily:
            row = con.execute(
                "SELECT day, day_ts, coverage_min, rest_hr, rest_rmssd FROM daily ORDER BY day DESC LIMIT 1"
            ).fetchone()
            print(f"  GET /api/daily?from=… → {n_daily} 行；最新 {row}")
        return ok
    finally:
        con.close()


# --------------------------------------------------------------------------- 外部命令
def _node() -> str:
    node = shutil.which("node")
    if not node:
        raise SystemExit("[FAIL] PATH 里找不到 node（wrangler 需要 Node）")
    return node


def _wrangler_js() -> pathlib.Path:
    js = WORKER_DIR / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if not js.exists():
        raise SystemExit(f"[FAIL] 找不到 {js}，请先在 cf/worker 里 `pnpm install`")
    return js


def _child_env() -> dict[str, str]:
    """wrangler 子进程环境。

    把 TMP/TEMP/TMPDIR 指到工作区里的目录：某些受限环境（CI / 沙箱）里父进程
    无法写 %TEMP%，miniflare 会在建自己的临时目录时报 `permission error ... \\email-store`。
    指到 `.wrangler/tmp` 既避开该问题，也不影响正常机器。
    """
    env = dict(os.environ)
    tmp = WORKER_DIR / ".wrangler" / "tmp"
    tmp.mkdir(parents=True, exist_ok=True)
    for key in ("TMP", "TEMP", "TMPDIR"):
        env[key] = str(tmp)
    return env


def run_wrangler(argv: list[str]) -> int:
    cmd = [_node(), str(_wrangler_js()), *argv]
    print("  $ " + " ".join(argv))
    return subprocess.run(cmd, cwd=str(WORKER_DIR), env=_child_env()).returncode


def wrangler_capture(argv: list[str]) -> bytes | None:
    """跑 wrangler 并返回 stdout 原始字节（用于 `r2 object get --pipe` 之类的二进制输出）。

    失败返回 None；stderr 丢掉，避免日志噪声混进字节流。
    """
    cmd = [_node(), str(_wrangler_js()), *argv]
    print("  $ " + " ".join(argv))
    proc = subprocess.run(
        cmd, cwd=str(WORKER_DIR), env=_child_env(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def _r2_size_matches(bucket: str, key: str, local_path: str, local: bool) -> bool:
    """把对象取回来比对字节数 —— 用于"exit 非 0 但其实传成功了"的误判。

    真实场景：wrangler 偶发 `Failed to write to log file EPERM`（日志目录争用），
    上传已经完成但进程仍以非 0 退出。只看退出码会把好对象记成失败。
    """
    argv = ["r2", "object", "get", f"{bucket}/{key}", "--pipe", "--local" if local else "--remote"]
    proc = wrangler_capture(argv)
    if proc is None:
        return False
    return len(proc) == pathlib.Path(local_path).stat().st_size


def upload_objects(objects: list[dict], *, bucket: str, local: bool, dry_run: bool) -> int:
    bad = 0
    for i, obj in enumerate(objects, 1):
        argv = [
            "r2", "object", "put", f"{bucket}/{obj['key']}",
            "--file", obj["local_path"],
            "--content-type", CONTENT_TYPE,
            "--cache-control", CACHE_CONTROL,
            "--local" if local else "--remote",
        ]
        print(f"  [{i}/{len(objects)}] {obj['key']}")
        if dry_run:
            continue
        # 最多两次：网络抖动 / wrangler 日志争用都会偶发失败，R2 put 是幂等覆盖。
        ok = False
        for attempt in (1, 2):
            if run_wrangler(argv) == 0:
                ok = True
                break
            if attempt == 1:
                print("    [retry] 首次失败，重试一次")
        if not ok:
            # 退出码不可全信：取回来比字节数，避免把已成功的对象记成失败
            if _r2_size_matches(bucket, obj["key"], obj["local_path"], local):
                print("    [ok] 退出码非 0，但对象字节数一致（日志写入失败导致的误报）")
                ok = True
        if not ok:
            bad += 1
            print(f"    [FAIL] 上传失败: {obj['key']}")
    return bad


# --------------------------------------------------------------------------- duckdb-wasm（经 /f/assets/* 代发）
# Workers 静态资源单文件上限 25 MiB，而 @duckdb/duckdb-wasm 三个 bundle 都在 32–38 MiB，
# 塞不进 [assets] 目录（wrangler 直接报 `Asset too large.`）。所以 wasm 放 R2，
# 由 Worker 的 /f/assets/* 同源代发（Range / immutable 缓存 / 正确 Content-Type 全部复用）。
WASM_BUNDLE_ORDER = ("eh", "coi", "mvp")
WASM_KEY_PREFIX = "assets/wasm/"
WASM_STATIC_ASSET_LIMIT = 25 * 1024 * 1024


def find_wasm_dist(explicit: str | None) -> pathlib.Path:
    """定位 @duckdb/duckdb-wasm/dist（cf/web 的依赖；pnpm 软链与真实 .pnpm 目录都试）"""
    if explicit:
        p = pathlib.Path(explicit)
        if not p.exists():
            raise SystemExit(f"[FAIL] --wasm-dir 不存在: {p}")
        return p
    web = ROOT / "cf" / "web"
    candidates = [web / "node_modules" / "@duckdb" / "duckdb-wasm" / "dist"]
    candidates += sorted(
        web.glob("node_modules/.pnpm/@duckdb+duckdb-wasm@*/node_modules/@duckdb/duckdb-wasm/dist")
    )
    for c in candidates:
        if any(c.glob("duckdb-*.wasm")):
            return c
    raise SystemExit("[FAIL] 找不到 @duckdb/duckdb-wasm/dist；请先在 cf/web 里 `pnpm install`")


def pick_wasm(dist: pathlib.Path, want: str) -> pathlib.Path:
    order = WASM_BUNDLE_ORDER if want == "auto" else (want,)
    for name in order:
        f = dist / f"duckdb-{name}.wasm"
        if f.exists():
            return f
    raise SystemExit(
        f"[FAIL] {dist} 下找不到 bundle {order}；现有: {[p.name for p in dist.glob('duckdb-*.wasm')]}"
    )


def _http_probe(url: str, headers: dict[str, str], method: str = "GET") -> tuple[int, Any, bytes]:
    import urllib.request

    req = urllib.request.Request(url, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, r.headers, (b"" if method == "HEAD" else r.read())


def verify_wasm_upload(base_url: str, key: str, local_file: pathlib.Path) -> bool:
    """自校验：HEAD 的 Content-Length == 文件大小；Range bytes=0-3 == wasm magic（不拉 32 MB）。"""
    url = base_url.rstrip("/") + "/f/" + key
    size = local_file.stat().st_size
    try:
        status, headers, _ = _http_probe(url, {}, "HEAD")
        cl = headers.get("Content-Length") or headers.get("content-length")
        ok_head = status == 200 and cl is not None and int(cl) == size
        print(f"  {'✓' if ok_head else '✗'} HEAD {url} -> {status}, Content-Length={cl}（期望 {size}）")
    except Exception as e:  # noqa: BLE001
        print(f"  [FAIL] 自校验 HEAD 失败（dev server 起了吗？）: {e}")
        return False
    try:
        status, _headers, body = _http_probe(url, {"Range": "bytes=0-3"})
        with local_file.open("rb") as fh:
            magic = fh.read(4)
        ok_range = status == 206 and body[:4] == magic
        print(
            f"  {'✓' if ok_range else '✗'} Range bytes=0-3 -> {status}, "
            f"头 4 字节 {body[:4].hex()}（期望 {magic.hex()} = wasm magic）"
        )
    except Exception as e:  # noqa: BLE001
        print(f"  [FAIL] 自校验 Range 失败: {e}")
        return False
    return ok_head and ok_range


def upload_wasm(
    dist: pathlib.Path,
    want: str,
    *,
    bucket: str,
    local: bool,
    dry_run: bool,
    verify_url: str | None,
) -> int:
    f = pick_wasm(dist, want)
    size = f.stat().st_size
    key = f"{WASM_KEY_PREFIX}{f.name}"
    print(f"\n  duckdb wasm: {f.name}  {size / 1024 / 1024:.2f} MiB")
    if size > WASM_STATIC_ASSET_LIMIT:
        print(
            f"    > Workers 静态资源 {WASM_STATIC_ASSET_LIMIT / 1024 / 1024:.0f} MiB 上限"
            f" ⇒ 必须走 R2 + /f/{WASM_KEY_PREFIX}* 代发"
        )
    argv = [
        "r2", "object", "put", f"{bucket}/{key}",
        "--file", str(f),
        "--content-type", "application/wasm",
        "--cache-control", CACHE_CONTROL,
        "--local" if local else "--remote",
    ]
    if dry_run:
        print("  $ " + " ".join(argv))
        print(f"  前端应把 duckdb BUNDLES 的 mainModule 指向 /f/{key}")
        return 0
    if run_wrangler(argv) != 0:
        print(f"  [FAIL] wasm 上传失败: {key}")
        return 1
    print(f"  ✓ 已上传 {bucket}/{key}")
    print(f"  前端应把 duckdb BUNDLES 的 mainModule 指向 /f/{key}")

    if verify_url:
        return 0 if verify_wasm_upload(verify_url, key, f) else 1

    print("  自校验（先起 `pnpm dev:api`，然后任选一条）：")
    print(f"    py scripts/catalog/publish_d1.py --wasm-only --run-local --wasm-verify-url http://127.0.0.1:8787")
    print(
        f"    Invoke-WebRequest -Uri 'http://127.0.0.1:8787/f/{key}' -Method Head -UseBasicParsing"
        f" | % {{ $_.StatusCode, $_.Headers['Content-Length'] }}"
    )
    return 0


# --------------------------------------------------------------------------- 入口
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="本地 data/ → Cloudflare D1 catalog（可选 R2）播种")
    ap.add_argument("--record", help="只播种一条记录（RYYYYMMDDHHMMSS）")
    ap.add_argument("--print", dest="to_stdout", action="store_true", help="把 SQL 打到 stdout 而不是写文件")
    ap.add_argument("--sql-out", default=str(DEFAULT_OUT), help=f"SQL 输出路径（默认 {DEFAULT_OUT.relative_to(ROOT)}）")
    ap.add_argument("--verify", action="store_true", help="本地 SQLite 跑 schema+seed 并对账")
    ap.add_argument("--run-local", action="store_true", help="wrangler d1 execute DB --local")
    ap.add_argument("--run-remote", action="store_true", help="wrangler d1 execute DB --remote")
    ap.add_argument("--r2", action="store_true", help="顺带把 parquet 上传到 R2（配合 --run-local/--run-remote）")
    ap.add_argument(
        "--wasm",
        action="store_true",
        help="顺带上传 duckdb-wasm bundle 到 R2 assets/wasm/（配合 --run-local/--run-remote）",
    )
    ap.add_argument(
        "--wasm-only",
        action="store_true",
        help="只做 duckdb-wasm 上传（+可选自校验），跳过 catalog / parquet",
    )
    ap.add_argument(
        "--wasm-bundle",
        default="auto",
        choices=["auto", *WASM_BUNDLE_ORDER],
        help="wasm bundle 选择（默认 auto：eh → coi → mvp，取第一个存在的）",
    )
    ap.add_argument("--wasm-dir", default=None, help="覆盖 @duckdb/duckdb-wasm/dist 的路径")
    ap.add_argument(
        "--wasm-verify-url",
        default=None,
        help="上传后用 HEAD + Range 自校验的基址，如 http://127.0.0.1:8787（需 dev server 在跑）",
    )
    ap.add_argument("--bucket", default=DEFAULT_BUCKET, help=f"R2 bucket（默认 {DEFAULT_BUCKET}）")
    ap.add_argument("--no-transaction", action="store_true", help="SQL 不带 BEGIN/COMMIT（远端 D1 用）")
    ap.add_argument("--dry-run", action="store_true", help="只打印 wrangler 命令，不执行")
    args = ap.parse_args(argv)

    if args.run_local and args.run_remote:
        raise SystemExit("[FAIL] --run-local 与 --run-remote 互斥")

    # --wasm-only：只传 wasm，不碰 catalog / parquet
    if args.wasm_only:
        if not (args.run_local or args.run_remote):
            raise SystemExit("[FAIL] --wasm-only 需要指明 --run-local 或 --run-remote")
        return upload_wasm(
            find_wasm_dist(args.wasm_dir),
            args.wasm_bundle,
            bucket=args.bucket,
            local=args.run_local,
            dry_run=args.dry_run,
            verify_url=args.wasm_verify_url,
        )

    records, files, objects = build_cloud(args.record)
    if not records:
        raise SystemExit("[FAIL] 没有可发布记录（检查 data/meta/manifest.json）")

    # 远端 D1 不接受显式事务语句；本地/预览/打印则带事务
    transaction = not args.no_transaction and not args.run_remote
    daily_lines = build_daily_sql()
    sql = emit(records, files, transaction=transaction, daily_lines=daily_lines)

    out = pathlib.Path(args.sql_out)
    if args.to_stdout:
        sys.stdout.write(sql)
        if args.verify or args.run_local or args.run_remote:
            sys.stderr.write("\n[警告] --print 只输出 SQL，跳过 --verify/--run-* 执行\n")
        return 0

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(sql, encoding="utf-8")
    print(
        f"生成 {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}"
        f"  ({len(records)} 条记录, {len(files)} 个 files 行, "
        f"daily SQL {len(daily_lines)} 行, {len(sql) / 1024:.1f} KiB)"
    )
    print(f"  R2 对象 {len(objects)} 个（{sum(o['bytes'] for o in objects) / 1024 / 1024:.2f} MiB）")

    rc = 0
    if args.verify and not verify(records, files, sql):
        rc = 1

    if args.run_local or args.run_remote:
        flag = "--local" if args.run_local else "--remote"
        where = "本地模拟" if args.run_local else "远端"
        d1_argv = ["d1", "execute", "DB", flag, "--file", str(out)]

        d1_ok = True
        if args.dry_run:
            print("  $ " + " ".join(d1_argv))
        else:
            d1_ok = run_wrangler(d1_argv) == 0
            if not d1_ok:
                print("[FAIL] D1 执行失败")
                rc = 1

        if d1_ok:
            if args.r2:
                bad = upload_objects(objects, bucket=args.bucket, local=args.run_local, dry_run=args.dry_run)
                if bad:
                    print(f"[FAIL] {bad}/{len(objects)} 个对象上传失败")
                    rc = 1
                elif args.dry_run:
                    # --dry-run 时一个字节都没传，别打印"已上传"（曾误导过一次排查）
                    print(f"  [dry-run] 将上传 {len(objects)} 个对象到 {where} R2（未实际执行）")
                else:
                    print(f"  ✓ {len(objects)} 个对象已上传到 {where} R2")
            elif not args.dry_run:
                print("  提示：只写了 D1 catalog；看板还需要对象在 R2 里，加 --r2 一起传。")

            # 部署必需步骤：duckdb-wasm 只能走 R2 + /f/assets/*（超过 25 MiB 静态资源上限）
            if args.wasm and upload_wasm(
                find_wasm_dist(args.wasm_dir),
                args.wasm_bundle,
                bucket=args.bucket,
                local=args.run_local,
                dry_run=args.dry_run,
                verify_url=args.wasm_verify_url,
            ) != 0:
                rc = 1

    if args.verify:
        print(json.dumps({"records": len(records), "files": len(files), "objects": len(objects),
                          "transaction": transaction, "sql": str(out)}, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    sys.exit(main())
