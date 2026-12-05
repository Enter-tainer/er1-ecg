# nk2 —— ER1 心电记录 → 标准格式 → DuckDB → NeuroKit2 分析

> **状态（2026-11）**：运行时 source of truth 已迁到浏览器（TypeScript + Rust/WASM）+ Cloudflare。
> `nk2/` 只保留**离线 backfill / 数据契约**链路：`pipeline/build_daily.py` 及其 import 的
> metrics/features/spectral/hrt/dc_hrt/metrics_wire/store 模块（daily 重算 + Rust↔Python 对拍，
> 见 `scripts/dev/daily_oracle.py`），外加 rust 测试工具 import 的 `build_metrics.py`。
> 其余 ETL / 分析 / 验证脚本（build_events/ingest/lake/standardize/ectopy/nk2_analyze/verify/tools…）
> 已随「Python 只留 backfill」清理删除，需要时从 git 历史取回；下文历史命令对已删脚本不再适用。

一条命令流水线，把乐普 ER1 的 `.dat` 心电记录变成**标准格式 + 可 SQL 查询的库 + 一套 HRV/形态学/质量指标 + 图**。

口径契约看 [`SPEC.md`](SPEC.md)，指标公式的唯一来源是 [`pipeline/metrics.py`](pipeline/metrics.py)。

---

## 1. 快速开始

> ⚠️ **环境已迁移（2026-10-19）**：仓库根目录现在是 **uv 项目**（`pyproject.toml` + `.venv`），
> 依赖装在 **`.venv`** 里；早先的 `$env:PYTHONPATH=.pylibs` 写法**已失效**（`.pylibs` 已删）。
> 下面命令里的 `py -3` 请一律换成 **`& "$w\.venv\Scripts\python.exe"`**（直接调 venv，绕开 uv 的缓存目录被沙箱拒的问题）。

```powershell
$w = "<repo>"
$py = "$w\.venv\Scripts\python.exe"              # ← 依赖都在这个 venv 里（duckdb / neurokit2 / pyarrow …）
$env:TMP = "$w\.tmp"; $env:TEMP = "$w\.tmp"      # 避开沙箱临时目录限制
# 沙箱里 pip 装包要用：& $py "$w\nk2\tools\sandbox_perm.py" -m pip install ...

# ① .dat → 标准格式（WFDB + Parquet）——可以一次给多个文件，也可以分次追加（幂等）
& $py "$w\nk2\pipeline\standardize.py" "C:\Users\<you>\Downloads\R20261018132306"

# ② NeuroKit2 分窗分析（**每条记录分开跑**；本沙箱不能用 multiprocessing，用 shard 起多个进程）
$R = "R20261018132306"                            # ← 换记录只改这里
& $py "$w\nk2\pipeline\nk2_analyze.py" --record $R --shard 0/6 --no-fig
& $py "$w\nk2\pipeline\nk2_analyze.py" --record $R --shard 1/6 --no-fig    # … 2/6 … 5/6
& $py "$w\nk2\pipeline\nk2_analyze.py" --record $R --aggregate-only          # 汇总 + 出图

# ③ 早搏 / DC / AC / HRT（同样按记录）
& $py "$w\nk2\pipeline\ectopy.py"  --record $R
& $py "$w\nk2\pipeline\dc_hrt.py"  --record $R

# ④ 入 DuckDB（读全部 parquet，天然多记录共存；幂等）
& $py "$w\nk2\pipeline\build_duckdb.py"

# ⑤ 验证（逐记录；库里只有 1 条时可省略 --record）
& $py "$w\nk2\pipeline\selftest_nk2.py"          # 全库对账 + 逐记录一致性（79 项）
& $py "$w\nk2\verify\verify_raw.py"    --record $R      # ALL PASS
py -3 "$w\nk2\verify\verify_peaks.py"  --record $R      # ALL PASS
py -3 "$w\nk2\verify\verify_dc_hrt.py" --record $R      # ALL PASS
py -3 "$w\nk2\verify\vendor_crosscheck.py"              # 与厂商 PDF 对账（默认那条记录）

# ⑥ 跨记录对比（夜间静息 vs 运动）→ 表 + 4 张图
py -3 "$w\nk2\pipeline\compare_records.py"

# ⑦ 随便查（v_metrics_all 一次查完 HRV + 早搏 + DC/HRT；compare_records 一条记录一行）
py -3 "$w\nk2\tools\q.py" "SELECT * FROM v_qc"
py -3 "$w\nk2\tools\q.py" "SELECT record_id, mean_hr, rmssd, dc, zone_vigorous_140_170 FROM compare_records"
```

`--limit 4 --workers 1` 可做冒烟测试；`--fresh` 忽略每窗缓存重算。

## 2. 目录

```
nk2/
├── SPEC.md              标准格式 / 表结构 / 指标口径契约（唯一口径来源）
├── README.md            本文件
└── pipeline/
    ├── build_daily.py   L2 `daily` 表：按本地日历日聚合，跨记录拼接
    ├── build_metrics.py L2 metrics：从 L1 events 派生的四张指标表
    ├── metrics.py       指标口径与公式（**唯一来源**，阈值全部集中在此）
    ├── metrics_wire.py  接线层：把 spectral / hrt / features 的新特征接进 L2
    ├── features.py      时域形态类特征：呼吸率、DFA a1/a2、心率碎裂、减速跑
    ├── spectral.py      频域 / 复杂度：分段频带功率、1/f 斜率、sample entropy、CVHR
    ├── hrt.py           HRT / 心律失常模式 / 节律不规则（纯函数）
    ├── dc_hrt.py        DC/AC（PRSA）与 HRT（TO/TS/TT）
    └── store.py         多记录存取：按 record_id 合并写 parquet、选记录、分目录
```

数据与图表产物（`out/`、`metrics/`、`fig/`）都在本机生成、不进版本控制。
`.dat` → WFDB/Parquet 的标准化入口依赖你本地的原始记录，未随仓库公开。


## 2.1 多记录（v3）

流水线从"单记录"改成"多记录"，规则只有三条：

1. **每条记录一个 `record_id`**，所有表都带它；写入按 `record_id` 合并 ⇒ **重复跑幂等、追加不覆盖**。
2. **脚本都要 `--record`**：库里 1 条可省略；多条不指定会**报错并列出候选**（绝不默默挑第一条）。
3. **中间产物按记录分目录**：窗口缓存 `out/nk2/windows/<id>/`、图 `fig/<id>/`、CSV `metrics/<id>/`。

追加一条新记录 = `standardize.py <文件>` →（shard 并行）`nk2_analyze.py --record` → `ectopy/dc_hrt --record` → `build_duckdb.py`。
细节见 `SPEC.md` §7。

## 3. 环境（本机特有的坑，换机器可忽略）

* **Python**：`py -3` = `C:\Python312\python.exe`；系统 site-packages 是空的。
* **依赖**：装在 `nk2/../.pylibs`（`pip install --target`），用 `PYTHONPATH` 引入。
  neurokit2 0.2.13 / numpy 2.5.4 / scipy 1.18.1 / pandas 2.3.3 / duckdb 1.5.6 / pyarrow 26.0.0 / wfdb 4.3.1 / matplotlib 3.11.2。
* **venv 建不起来、uv 不可用**：沙箱里 `ensurepip` 与 uv 的 managed Python 都写不进去。
* **pip 必须包一层**：`py -3 nk2\tools\sandbox_perm.py -m pip install ...`
  （原因：`tempfile.mkdtemp` 的 0700 在 Windows 上写出受保护 DACL，沙箱令牌进不去自己的临时目录）。
* **不能用 `multiprocessing.Pool`**：沙箱禁止命名管道（`WinError 5`）⇒ 用 `--shard K/N` 起多个外部进程。
* 详情见 `设计记录（未随仓库公开）` 第 1 节。

## 4. 设计要点（为什么这么写）

1. **一个口径只有一个来源**：阈值/公式都在 `metrics.py`，表结构/指标名都在 `SPEC.md`，SQL 里不写魔数。
2. **原始数据只解码一次、两级标准**：WFDB 给通用工具链（只含有效样本），Parquet 留完整网格（含填充 + `valid` 标记）用于审计。
3. **必过三重校验才产出**：magic、`dataCrc`、`样本数 == recordingTime×125`；任一不过直接抛错，不产"看着能跑"的脏数据。
4. **分窗 + 缓存**：300 s 窗带 5 s guard，边界天然不重不漏；每窗落盘 JSON ⇒ 可断点续跑、可多进程、可复算聚合。
5. **可追溯**：每个指标带 `method`（哪个函数/哪版 neurokit2）与 `n_used`；算不出写 NULL 并在 `note` 写原因。
6. **只读查询**：写库只走 `build_duckdb.py`，`q.py` 以 `read_only=True` 打开。
7. **机器可判定的验收**：72 项自检 + 3 个独立验证脚本（解码级 / R 峰级 / DC-HRT 级），全部 exit 0 才算跑通。
8. **图与时间**：所有图横轴用**本地时间（UTC+8）**，起点从 `records.t0_local` 读，不硬编码、不用 UTC。

## 5. 免责声明

输出为**科研/工程指标，非医疗器械诊断结论**。单导 125 Hz 无法替代 12 导临床心电；
房颤/异位相关指标是**筛查代理**。原始数据含个人健康信息，请勿外传。
