# 标准格式与数据契约（v1）

> 本文件是流水线的**唯一共享契约**。任何成员写出的文件必须符合这里的表名/列名/单位/命名规则；
> 改动契约必须先改本文件并在 `nk2/REPORT.md` 记录。

## 0. 输入

| 项 | 值 |
|---|---|
| 源文件 | `C:\Users\<you>\Downloads\R20261017222040`（无扩展名，实为 ER1 `R*.dat`） |
| 格式 | 乐普 ER1 单导心电记录：10 B 头 + DataConvert 差分压缩样本区 + 20 B 尾（`recordingTime` u32 / `dataCrc` u16 / reserved 10 / magic `0xA55A0438`） |
| 头内 RTC | `01 EA07 0A 11 16 14 23 00 00` → 2026-10-17 22:20:35（**记录开始时刻**，比文件名早 5 s，两例官方样本同样差 5 s） |
| 采样率 | 125 Hz，单导（官方文本格式标 `II`） |
| ADC→mV | `mv = adc × 1806.3/732119.04`（= ×0.00246725…，等价 gain ≈ 405.31 ADU/mV） |
| 特殊值 | `adc == 32767 (0x7FFF)` = 设备填充/无效点，官方解析为 **0.0 mV** |
| 本文件实测 | `recordingTime=53910 s`、解码样本数 **6,738,750 = 53910 × 125（精确相等）**、`dataCrc` 校验通过 |

## 1. 标准格式：三层数据湖（`data/`）— **v3**

> **按"重算代价"分层，不按数据主题分层。** 判断标准只有一条：重建需要多少时间。
> L0 不可重建 / L1 重算 112 s/条 / L2 重算秒级。三层各自被允许的清理策略因此不同。

```
data/
├── meta/manifest.json                 记录索引 + 溯源凭证
├── signal/record_id=*/part-*.parquet  L0  master，不可重建
├── events/record_id=*/part-*.parquet  L1  峰值检测产物，重建 112 s/条
└── metrics/<table>/record_id=*/…      L2  可整层删除重算
```

| 层 | 内容 | 体积 | 重建代价 | 清理策略 |
|---|---|---|---|---|
| **L0** `signal/` | 原始 ADC 波形 | 13.42 MB | **不可重建** | 永不删 |
| **L1** `events/` | R 峰 + RR 间期 + 形态/早搏证据 | 2.38 MB | 3.7 s / 1.6 s 每条 | 仅在换峰值算法时重跑 |
| **L2** `metrics/` | 派生指标（5 张表） | 0.32 MB | 约 20 s 全量 | `rm -rf` 随时重建 |

**依赖单向**：`L0 --> L1 --> L2`。改指标公式只动 L2；改峰值算法只动 L1；
只有加新记录才写 L0。**不要跨层混放**——旧结构把三者平级塞进一个目录，
导致无法对任何一层单独做清理或重建。

构建：`ingest.py`(L0) → `build_events.py`(L1) → `build_metrics.py`(L2) →
`build_daily.py`(L2 日级表)，读取统一走 `lake.py`，自测 `selftest_lake.py`。

### 1.1 L0 master：`data/signal/`

> **原始 `.dat` 不再保留**：`dat -> 表` 是无损的（样本逐点一致），
> 丢掉的只是"原始用了哪种合法差分编码"这一冗余自由度，不是数据。
> 入库由 `nk2/pipeline/ingest.py` 完成。
>
> **本节描述的是本地 Python 数据湖，仍然是 parquet。** 云端的 signal 层已换成
> 自研 ECGL0 容器（`data/signal/record_id=<RID>/data.ecgl0`，约 1.9× 于本节的
> parquet、支持窗口随机访问），由 `rust/` 侧编码，见
> `docs/cloud-native-plan.md` §7.1。两边**数值语义完全一致**（同一份 ADC、同一套
> `valid = adc != 32767`），只是容器不同；`scripts/cloud/migrate_l0.py` 负责把本地
> parquet 转成云端 ECGL0，并逐点校验后再删旧对象。

| 列 | 类型 | 说明 |
|---|---|---|
| `ts` | `TIMESTAMP(ms, tz=UTC)` | 绝对时间；`ts = t0 + i×8ms`，**单调匀速无缺口** |
| `adc` | `INT16` | 原始 ADC，**含**设备 `0x7FFF` 填充点 |
| `valid` | `BOOLEAN` | `adc != 32767` |

* `record_id` 只在**目录名**里（hive 分区），不写进文件；
  `read_parquet(..., hive_partitioning=true)` 可还原并用于 `WHERE`。
* **完整网格**：`count(*) == recordingTime × 125` 恒成立（实测两条记录分别
  6,738,750 / 3,843,750 点，与尾字段精确相等）。
* **不存** `sample_index` / `mv` / `t_sec`：都是 `ts` 和 `adc` 的纯函数，用 SQL 现算。
  需要序号时用 `row_number() OVER (PARTITION BY record_id ORDER BY ts)`，**不要依赖物理行序**。
* **编码契约（强制）**：`compression='zstd', compression_level=9, use_dictionary=False,
  column_encoding={'ts':'DELTA_BINARY_PACKED','adc':'DELTA_BINARY_PACKED'}`。
  `use_dictionary=False` 是必须的——否则 pyarrow 直接抛 `ValueError`。
  **禁止用 DuckDB `COPY ... (FORMAT PARQUET)` 重写本表**：它不接受编码参数，
  实测体积从 8.24 涨到 20.35 MB（2.47×），且 `ENCODING` 参数报 `Not implemented`。
* **体积基准**：13.42 MB / 10,582,500 点 = **1.268 B/点**（zstd-9）。
  若某次产出超过 1.3 B/点或 15 MB，说明编码参数丢了，是 bug 不是数据问题。

**时基决策**：`t0` 取**文件名** `RYYYYMMDDHHMMSS`（Asia/Shanghai），不取头内 RTC。
实测两条记录 RTC 恒比文件名**早 5 s**（与 §1.4 的官方样本规律一致）。
偏移量记入 manifest，需要时可用。

### 1.2 L1 events：`data/events/`

> **这是唯一值得物化的派生物**——峰值检测是链路里最贵的一步
> （实测纯 `ecg_clean`+`ecg_peaks` 1.19 s / 15 h，含形态学证据后整条 3.7 s）。

| 列 | 类型 | 说明 |
|---|---|---|
| `r_peak_ts` | `TIMESTAMP(ns, tz=UTC)` | 绝对时间。**存绝对时间而非 window_id/相对秒** |
| `r_peak_index` | `INT32` | 整数样本位，用于回查 L0 波形 |
| `r_peak_frac` | `FLOAT` | 亚采样小数（±0.5 样本）。**125 Hz 下 HRV 不失真的前提** |
| `rr_ms` | `FLOAT` | 该间期起点 `r_peak_ts` 到下一拍的间期 |
| `is_nn` | `BOOLEAN` | 通过 NN 滤波（250–2500 ms + 31 拍滑动中位数 ±50%） |
| `quality` | `FLOAT` | `1 − |rr − 31拍滑动中位数| / 中位数`，clamp 到 [0,1] |
| `morph_corr` | `FLOAT` | 该拍 QRS 与主导模板的相关系数（±120 ms 窗，两轮模板） |
| `prominence_ratio` | `FLOAT` | R 峰突出度 / 31 拍滑动中位数。`< 0.50` ⇒ 疑似噪声尖峰 |
| `qrs_width_ms` | `FLOAT` | 从清洗信号直接量的 QRS 宽度（125 Hz 分辨率 8 ms，**仅粗量**；±150 ms 窗 ⇒ 上限 296 ms，饱和值无意义） |
| `ectopic_class` | `VARCHAR` | `PVC_like` / `PAC_like`；**非早搏为 NULL**（不用字符串 "none"） |
| `ectopic_rule` | `VARCHAR` | `short_pause`（短+代偿）/ `couplet_first`（成对定向补检） |
| `artifact_suspect` | `BOOLEAN` | `prominence_ratio < 0.50`。**行级属性、不是早搏专属**，统计伪差须与 `ectopic_class IS NOT NULL` 相与 |
| `ectopic_reliable` | `BOOLEAN` | `ectopic & ~artifact_suspect` |
| `rr_ratio_local` | `FLOAT` | `rr_ms / 31拍滑动中位数`。诊断漏检/早搏的基本量 |
| `missed_beat_suspect` | `BOOLEAN` | `rr_ratio_local > 1.8` 且 `is_nn=false`。**疑似漏检 R 峰，不等于停搏** |

> ⚠️ **RR > 2 s 不等于停搏（实测结论，务必看）**：本库 4 条记录共 6 次 RR>2000 ms
> （rec1 0 / rec2 3 / rec3 1 / rec4 2）。**逐次回读 L0 波形复核**，用 Pan-Tompkins
> 在"停搏"间隙内部检出 **2–6 个 QRS**：
>
> | 时刻 | RR | 前 5 拍 HR | 间隙内 QRS | 峰峰值 |
> |---|---|---|---|---|
> | 10-18 19:02:11 | 2195 ms | 134 bpm | 4 | 9.26 mV |
> | 10-18 19:09:14 | 2005 ms | 145 | 5 | 3.64 mV |
> | 10-18 19:18:28 | 2169 ms | 164 | 5 | 5.34 mV |
> | 10-19 12:56:03 | 2386 ms | 65 | 2 | 9.10 mV |
> | 10-20 16:19:58 | 2925 ms | 82 | 6 | 11.61 mV |
> | 10-20 16:55:46 | 2228 ms | 77 | 0 | 9.16 mV |
>
> 峰峰值 9–11.6 mV（夜间基线 3.2–3.9 mV）⇒ 大伪影段使 `nk.ecg_peaks` 漏检。
> **6/6 全部是漏检，真实停搏 0 次。** 纯 RR 层面无法区分"真停搏"和"漏了 k 拍"
> （70 bpm 下真停搏 2 s 也是 2.3 倍），所以只打 `missed_beat_suspect` 标记，
> 由 L2 扣减后再报"停搏候选"。

> **检峰修复层：审计过，但 2026-11-08 决定不启用。**
> 我们做过一版"检出之后补漏检/剔假峰"的后处理（局部 QRS 模板 NCC + 桥接比判据），
> 在 230 h / 847 k RR 上审计确认了 418 处漏检间隙与 820 个假峰，A/B 也通过了
> （SDNN/RMSSD 变化 <1%），但它是**启发式阈值**、只在 14 条单设备记录上调过参，
> 且会改动"逐拍事实层"。最终决定：**events 保持检测器原始输出不变**，
> 偏差只通过 L2 的稳健统计口径（`hr_1min.hr_p05/hr_p95`）在展示层消化。
> 审计数据保留在 `设计记录（未随仓库公开）`，将来若要启用可据此恢复实现。

> **`quality` 的旧口径是 bug（已修）**：曾用**全记录**中位数算
> `1 − |rr − median(rr)| / median(rr)`。rec2 全局中位 RR≈500 ms、睡眠期 RR 1200 ms
> ⇒ 算出 −0.4 被 clip 成 0，昼夜被系统性压低到 0.7 附近、失去区分度
> （不是"夜间恒为 0"，实际夜间 mean 是 0.70–0.83）。现改 31 拍**滑动**中位数，
> 夜间 mean 升到 0.94。

> **早搏口径**：默认 `--profile strict`（PREM 0.80 / PAUSE 1.30）。实测 rec1 给 **28 个**，
> 与厂商报告 27 个（22 室上性 + 5 室性）同量级；宽松档 0.85/1.10 给 **177 个**，
> **过度检出约 6.5 倍**，仅保留供对照。

> ⚠️ **`PVC_like` / `PAC_like` 的二分不可当负荷报**：实测 rec1 判 93% `PVC_like`，
> 而厂商报告 81% 是室上性，**方向相反**。单导无法区分室早与"伴室内差异传导的房早"。
> 下游只报可靠早搏总数 + 形态学推断占比，**不要**把 `pvc_like_count` 当 PVC 负荷。

**为什么存绝对时间**：旧结构 19 张表**全部**用 `window_id`/`hour_index`/`t_start_sec`，
每个查询都要 `JOIN records` 再算 `t0 + 偏移`，且算出来是裸 `TIMESTAMP`（无时区），
Grafana 会当本地时间渲染，**面板整体差 8 小时**。存绝对时间，一次算对。

### 1.3 L2 metrics：`data/metrics/`

五张表，**全部带 tz-aware 绝对时间**，**全部可整层删除重建**：

| 表 | 粒度 | 时间列 | 主要列 |
|---|---|---|---|
| `hr_1min` | 1 分钟 | `ts` | `n_beats, mean_hr, min_hr, max_hr, mean_rr_ms, artifact_frac, mean_sqi, hours_since_start, hr_p05, hr_p95` |
| `hrv_5min` | 5 分钟 | `ts` | 时域/频域/Poincaré/DFA/DC-AC + `sampen` + HRF(`pip,ials,pss,pas`) + 减速跑(`dr2,dr4,dr8`)，共 42 列 |
| `hourly` | 1 小时 | `hour_ts` | 上述部分 + `hti, tinn, rsp_*`（EDR 呼吸率）+ 事件负荷 + `ectopic_count/pvc_like_count/pac_like_count/couplets/triplets/nsvt/bigeminy_runs` + 不规则负荷，共 45 列 |
| `record_summary` | 1 条记录 | `t0, t_end` | 61 列。**`sdnn_record/rmssd_record/pnn50_record/hti_record/sd1_record/sd2_record`**（旧名 `*_24h` 是错的，见下）+ 频域 + HRF + HRT + 心律失常模式 |
| **`daily`** | **1 个本地日历日** | `day_ts` | 109 列（`daily-2026.10e` 实测）。**跨记录拼接**：`n_records, records, coverage_pct, gap_max_s` + 全天 HRV + 昼夜/HR dip/cosinor + 频域 + HRF + HRT + 事件 + **静息档** |

> **`hr_1min.hr_p05` / `hr_p95`（`metrics-2026.11` / Rust `rus1.1` 起，追加列）**：
> 该分钟**逐拍瞬时 HR**（`60000/rr_ms`，含非 NN，与 `min_hr`/`max_hr` 同源）的 5%/95% 分位，
> 口径 = numpy `percentile(method="linear")`（Rust 侧 `metrics::percentile` 逐位对齐）。
> 用途：`min_hr`/`max_hr` 是**极值**，一分钟里只要残留 1 个漏检/误检拍就会被打到 20 / 200 bpm；
> 看板的 HR 波动带用 p05–p95 而不是 min–max（实测 `min<40` 的分钟 576→64、`min<25` 21→0），
> **`min_hr`/`max_hr` 的语义与数值不变**，只是多给一组稳健上下沿。旧对象没有这两列 ⇒ 读取方按缺失回退。


#### `daily` 的静息档列（`daily-2026.10d` 起）

看板不再自己算日级物理量，**所有"一天"的口径都以本表为唯一来源**。为支撑这一点新增：

| 列 | 含义 | 关键约定 |
|---|---|---|
| `resting_hr` | 1min 均值做 30min 滚动中位后的**最低值** | 当日"底盘"。与 `night_hr_clock`（00–06 时钟窗均值）是**两个不同的量**，不要混用 |
| `rest_hr_gate` / `rest_hr_ref` | 当日静息门的**门值** / 个人参考 P25 | 见下面的自适应门 |
| `rest_hr` | 过门窗口的 HR 中位 | **必须与 `rest_rmssd` 一起读**，否则分不清"HRV 变了"和"HR 变了" |
| `rest_win_n` / `rest_frac` | 过静息门的 5min 窗数 / 占比 | 门 = `usable ∧ mean_hr ≤ rest_hr_gate ∧ n_nn ≥ 100` |
| `rest_rmssd` / `rest_sdnn` / `rest_dfa_a1` / `rest_dc_ms` / `rest_ac_ms` | 过门窗口的**中位数** | **全天**静息窗，**不绑夜间** —— 白天只要静息也进样本 |
| `active_min` | `mean_hr > 100` 的分钟数 | 纯测量事实，**不判断是不是运动** |
| `rr_gt2s_count` / `rr_gt3s_count` | RR>2s / >3s 的**事实**计数 | 不解释 |
| `missed_beat_suspect_count` | 疑似漏检 R 峰数 | 见 §1.2 的波形复核证据 |
| `pause_candidate_gt2s` | `rr_gt2s 且非漏检` = 停搏**候选** | 本库实测 = 0（6/6 都是漏检） |

#### 静息门是**个人自适应**的（`daily-2026.10e` 起）

```
rest_hr_gate = min(100, P25(1min mean_hr) + 12)     # 本库实测 66.1 bpm（参考 54.1）
```

**为什么不用固定 100 bpm**：本人 1min HR 分布 P25=54.1 / P50=65.9 / P75=76.9 / max=175。
固定 100 等于把 90–100 bpm 的**轻度活动**当成静息。实测影响：
固定 100 → `rest_rmssd` 77–81 ms；自适应 66 → **98–112 ms**（真正静息段的 HRV 本来就高）。

依据：HRV 必须按个体自身静息档位解读（Umetani 1998 年龄/性别分层；
Monfredi 2014 心率–HRV 反比关系）。固定阈值把个体差异抹平。
绝对上限 100 与 P25+12 余量共同防止"参考算歪"（如长期卧床者 P25 极低）。

**一次性用全量历史定门、所有天重算**（非因果）。刻意如此：若门限随历史逐日收紧，
同一个人会看到 `rest_rmssd` 因**定义变化**而跳一下，看起来像生理变化。
L2 是整体重建的，所以前瞻性问题不存在。天数 <3 时退回兜底门 100。

> **为什么 HRV 不再"只在夜间看"**：夜间窗口依赖睡眠分期，而本设备没有分期能力
> （实测结论：单导 ECG 无法可靠定入睡/起床时刻，见 `设计记录（未随仓库公开）`）；
> 静息窗（HR 低 + NN 够）白天也能算，且与传统 HRV 可比。所以 L2 的日级 HRV
> 一律用**全天静息窗**，命名为 `rest_*` 而不是 `night_*` —— 语义上不假设有睡眠信息。

每行额外带两列溯源信息：

| 列 | 说明 |
|---|---|
| `formula_version` | 公式版本，如 `events-2026.10c` / `metrics-2026.11`（含 `hr_p05/p95`）/ `daily-2026.10` |
| `computed_at` | 计算时间（UTC） |

> **为什么需要版本号**：旧代码里 `ectopic_burden_pct` 出现过**两处同名碰撞**
> （0.1799 vs 0.3326，来自不同来源）。没有版本号，分不清一个数字是谁算的。

#### `daily` 为什么必须单独存在

连续佩戴时**一天会跨多条记录**。实测本库 2026-10-18：

    22:20 起  R20261017222040  00:00:00 – 13:18:36  (46,237 RR)
              R20261018132306  13:23:06 – 21:54:49  (55,720 RR)
              中间 271 s 真实空档

`record_summary` 按**记录**切，这一天被劈成两半，昼夜节律 / HR dip / SDANN
这类**必须整天**才能算的指标在记录粒度上根本无从谈起。`daily` 按本地日历日
（Asia/Shanghai 00:00–24:00）跨记录聚合，`day_ts` 存该日零点的绝对时刻（UTC）。

* 缺口如实记录：`gap_max_s` / `n_gap_gt60s` / `n_gap_gt5min` / `coverage_pct`，
  **不插值**，看板画断线。
* 昼夜用**固定时钟窗**（夜 00–06、日 08–20）。本设备**无睡眠分期**，这是代理口径，
  字段名带 `_clock` 明示。`span_h < 18 h` 时昼夜/余弦列留 NULL 且
  `circadian_ok=False`——**不拿半天数据编节律**。
* **HR dip 有可靠性守卫**（重要）：`(day_hr − night_hr)/day_hr` 只在"日间心率是
  静息清醒基线"时才有意义。白天有长时间高心率负荷时 day_hr 被抬高，dip 会算出
  40–50%（生理正常值 10–20%）。实测 2026-10-18 日窗 **51.8%** 的拍子 HR>100
  （含 4 h 高心率段），dip 算出 **47.7%**——荒谬。
  所以输出 `day_hr_gt100_pct` 与 `hr_dip_reliable`；
  `day_hr_gt100_pct > DIP_MAX_DAY_HR_GT100_PCT(25%)` 时 **`hr_dip_pct` 置 NULL**。
  实测分得很开：10-18 = 51.8%（不可靠）vs 10-19 = 9.6% / 10-20 = 13.3%（可靠，
  dip 20.5% / 26.4%）。**宁可留空并写明原因，也不给一个会被误读的数字。**
* 日级指标在**当天完整 NN 序列**上重算，不是拿 `hrv_5min` 求平均（后者会低估 SDNN、
  稀释 PRSA 锚点）。

**指标口径约束（依据 `HRV指标全集调研报告.md` + `设计记录（未随仓库公开）`）**：

* **SDNN 需要足够长窗口**：报告 §6.4 说 60 s 勉强、240 s 稳妥。
  所以 `hr_1min` **不算 SDNN**（1 min 太短），只在 `hrv_5min` 及以上算。
* **日级 SDNN 受昼夜趋势主导**：实测 10-18 心率从夜里 48 升到下午 135 bpm，
  SDNN 295.5 ms 而 SDNN index 仅 88.2（比值 3.35）。**必须与 SDNN index 同看**，
  单看 SDNN 会把"白天运动多"误读成"HRV 高"。
* **HTI/TINN 是几何法**，1996 原文要求 ≥20 min，故只在 `hourly` 及以上算。
* **pNN50 对量化误差最敏感**（实测插值前后差 +1.52%，vs SDNN +0.02%），保留但须知；
  125 Hz = 8 ms 量化，优先用 RMSSD。
* **LF/HF 不标注"交感/副交感平衡"**：1996 原文措辞就是 "considered by some
  investigators"，本身有争议；2026 指南原话是 "not valid and should not be interpreted as such"。
* **LFnu/HFnu 按 Task Force 口径 `LF/(LF+HF)`**，**不是** nk2 的 `LF/TP`
  （TP 含 ULF+VLF，nk2 的 LFn+HFn 常年远小于 100%，与文献不可比）。
* **ULF 只在时长 ≥2 h 时输出**（`record_summary` / `daily` 有值，`hrv_5min` 恒 NULL）。
* **DC/AC 已输出**（`hrv_5min.dc_ms/ac_ms`、`daily`、`record_summary`）：按
  Schmidt 1999 / Bauer 2006 的 PRSA 口径，L=5。**与室早无关**——室早相关的是 HRT。
  早先"不输出"的判断是**错的**，起因是把 DC 误当成 HRT 的减速序列。
* **HRT 只在记录级 / 日级算**：需 ≥20 个合格 Grimm VPCS（`HRT_MIN_PVC`）。
  逐小时只有 1–4 个室早，永远达不到门槛，故 `hourly` 的 HRT 列**恒为 NULL**（保留占位以保持 schema 一致）。
* **`*_24h` 旧名是错的（已改 `*_record`）**：窗口其实是"整条记录"（15.0 h / 8.5 h）。
  两条时长差 1.75 倍的记录，SDNN 205 对 132 **没有可比性**。真正的 24 h 指标在 `daily`。
* **CVHR 不输出**：实现存在（`spectral.cvhr_minutes`）但**校准失败**——运动段包络幅度
  10.46 bpm 是睡眠段 3.82 的 2.7 倍，阴性对照判成 100% 阳性；根因是**无睡眠分期**
  且**无呼吸暂停金标准**。详见 §7 与 `spectral.py` docstring。

### 1.4 交换标准：WFDB（`nk2/out/standard/`）
给临床/科研工具链（WFDB / MNE / PhysioNet 生态）读的标准心电格式。

| 文件 | 说明 |
|---|---|
| `R20261017222040.hea` | WFDB 头：`nsig=1, fs=125, fmt=16`，`gain=405.317…(0)/mV`，`start time = 2026-10-17 22:20:40` |
| `R20261017222040.dat` | int16 LE 原始样本 |
| `R20261017222040_meta.json` | 全部元数据 + 校验结果 + 质量概况 |

**约定**：WFDB 文件**只含有效样本**（截掉尾部填充），保证任何标准读取器拿到干净信号。
完整网格（含填充点）以 §1.2 的 Parquet 为准。

**时基**：文件名 `R20261017222040` ⇒ 记录起点本地时间 `t0_local = 2026-10-17 22:20:40 (+08:00)`，
对应 `t0_utc = 2026-10-17 14:20:40Z`。头内 RTC = 2026-10-17 22:20:35（**早 5 s**；官方样本
`R20210930114104` 同样早 5 s，是稳定规律而非本文件异常），单独记为 `rtc_header`，
`rtc_offset_s = +5.0`，两者都入库。WFDB 头按规范写**本地时间**；`records.t0_utc` 写 UTC。
HRV 只依赖相对时间，5 s 偏差不影响任何 HRV 指标，只影响"这段心搏对应墙上几点"。

### 1.5 历史结构：旧 Parquet 层（`nk2/out/parquet/`）→ DuckDB

> ⚠️ **本节描述的结构已删除，仅作历史记录。**
> 旧的 19 张表已删除 16 张，仅保留 `rr_intervals` / `beats` / `ectopy_*`（L1 数据源）。
> 留着只为读懂旧代码。

#### `records.parquet`（**已删除**，元数据进 `data/meta/manifest.json`）
```
record_id TEXT, source_path TEXT, source_sha256 TEXT, file_version TEXT, device_model INT,
file_size_bytes BIGINT, payload_bytes BIGINT,
n_grid_samples INT, n_valid_samples INT, n_padding_samples INT, n_flat_samples INT,
sample_rate_hz DOUBLE, adc_scale_mv DOUBLE,
duration_s DOUBLE, valid_duration_s DOUBLE,
rtc_header TIMESTAMP, t0_local TIMESTAMP, t0_utc TIMESTAMP, start_time_source TEXT, rtc_offset_s DOUBLE,
data_crc_stored TEXT, data_crc_calc TEXT, crc_ok BOOLEAN, magic TEXT, magic_ok BOOLEAN,
decode_impl TEXT, created_utc TIMESTAMP
```

#### `samples.parquet`（**已删除**，103 MB → 被 L0 的 13.42 MB 取代）
```
record_id TEXT, sample_index INT, t_sec DOUBLE, adc SMALLINT, mv FLOAT, valid BOOLEAN
```
* ~~`sample_index` 从 0 连续到 `n_grid_samples-1`；`t_sec = sample_index / 125`~~
* ~~`valid=false` ⇒ `mv = 0.0`；分析必须过滤 `valid`~~
* ~~绝对时间：`t0_utc + INTERVAL (t_sec) SECOND`~~

> 保留本节仅为读懂旧代码（`standardize.py`）。
> **`build_duckdb.py` 与 `nk2/sql/` 也已删除**：前者把 parquet 装进 `.duckdb`
> （256 MB 含 132 MB 碎片，`VACUUM` 回收 0），后者输出裸 `TIMESTAMP`（Grafana 差 8 小时）。
> 现在读数据统一走 `lake.py`。
> 新代码一律读 §1.0 的 `data/signal/`；`mv` 用 `adc * 0.0024672509` 现算。

#### `segments.parquet`（异常/无效区段）
```
record_id TEXT, kind TEXT, start_index INT, end_index INT, start_sec DOUBLE, end_sec DOUBLE,
n_samples INT, note TEXT
```
`kind ∈ {padding, flatline, zero_flatline, saturation, lead_off_suspect}`（闭区间）。

## 2. NeuroKit2 分析产物（`nk2/out/parquet/`）

> ⚠️ **本节大部分表已删除**（v3）。保留的只有 `rr_intervals` / `beats` / `ectopy_*`，
> 它们是 L1 的数据源。下表标注了每张表的当前状态。

| 表 | 粒度 | 关键列 | v3 状态 |
|---|---|---|---|
| `rr_intervals.parquet` | 1 行/心搏间期 | `record_id, method, window_id, beat_index, r_peak_index, r_peak_t_sec, rr_ms, hr_bpm, quality` | **保留**（L1 源） |
| `beats.parquet` | 1 行/心搏 | `record_id, method, r_peak_index, r_peak_t_sec, r_amp_mv, qrs_on_sec, qrs_off_sec, qrs_ms, p_peak_sec, t_peak_sec, pr_ms, qt_ms, qtc_bazett_ms` | **保留**（L1 源） |
| `hrv_windows.parquet` | 1 行/分析窗 | `record_id, window_id, t_start_sec, t_end_sec, n_beats, mean_hr_bpm, sdnn_ms, rmssd_ms, pnn50, sd1_ms, sd2_ms, lf_ms2, hf_ms2, lf_hf, sqi, usable` | **已删除** → `data/metrics/hrv_5min` |
| `quality_windows.parquet` | 1 行/窗 | `record_id, window_id, t_start_sec, t_end_sec, mean_sqi, flat_frac, sat_frac, noise_frac, usable` | **已删除** → 并入 `hrv_5min` 的 `mean_sqi`/`artifact_frac` |
| `hrv_global.parquet` | 1 行/记录（长表） | `record_id, scope, metric, value, unit, method, n_used, note` | **已删除** → `data/metrics/record_summary` |
| `hr_hourly.parquet` | 1 行/小时 | `record_id, hour_index, t_start_sec, n_beats, mean_hr_bpm, min_hr_bpm, max_hr_bpm, sdnn_ms, rmssd_ms, pnn50, artifact_frac` | **已删除** → `data/metrics/hourly` |

> **v2 增补**：早搏 / DC / AC / HRT 的表结构、口径与阈值见 **§6**（同一套命名与 NULL 规则）。
> **v3 变更**：`dc_ac_*` / `hrt_*` / `prsa` / `compare_records` / `records` / `samples` / `segments`
> 已全部删除，理由见 §1.3 与 §6。

### 指标命名规则（强制）
* 单位后缀：`_ms`(毫秒) `_bpm`(次/分) `_s`(秒) `_pct`(百分数 0–100) `_frac`(比例 0–1) `_ms2`(ms²) `_mv`(毫伏)。
* 无法计算一律 `NULL`，并在 `note` 里写原因（禁止用 0 或 -1 冒充）。
* 每个指标必须能追溯到算法：`method` 列写 `neurokit2:<version>:<function>` 或 `self:<script>`。

### 长表 `hrv_global.metric` 的受控取值
**时域**：`mean_rr`, `sdnn`, `sdann`, `sdnn_index`, `rmssd`, `sdsd`, `nn50`, `pnn50`, `cvnn`, `hrv_triangular_index`, `tinn`, `mean_hr`, `min_hr`, `max_hr`, `hr_range`, `hr_std`
**频域**：`vlf_power`, `lf_power`, `hf_power`, `total_power`, `lf_hf`, `lf_nu`, `hf_nu`, `lf_peak`, `hf_peak`
**非线性**：`sd1`, `sd2`, `sd1_sd2`, `sample_entropy`, `dfa_alpha1`, `dfa_alpha2`, `higuchi_fd`, `katz_fd`
**负荷/事件**：`tachycardia_burden_pct`(HR>100), `bradycardia_burden_pct`(HR<50), `pause_count_gt2s`, `pause_count_gt3s`, `ectopic_candidate_count`, `ectopic_burden_pct`, `irregular_burden_pct`(AF 筛查代理), `hrv_usable_hours`
**质量**：`valid_signal_pct`, `flat_signal_pct`, `padding_pct`, `mean_sqi`, `pct_windows_usable`

## 3. 阈值/口径（写死，避免各写各的）
| 口径 | 取值 |
|---|---|
| 分析窗 | 300 s，相邻窗不重叠，chunk 边界 guard ±5 s（窗内 `ecd_peaks` 结果只保留窗心 ±150 s） |
| NN 过滤 | `rr_ms ∈ [250, 2500]` 且 `|rr - 局部中位数|/局部中位数 < 0.5`（局部 = 31 拍滑动中位数） |
| 异位搏动候选 | `rr < 0.85×median31` 且 下一拍 `rr > 1.10×median31` |
| 停搏 | `rr > 2000 ms` 先记 `rr_gt2s_count`（**纯事实，不解释**）；再扣除 `missed_beat_suspect` 得到 `pause_count_gt2s`（停搏**候选**，需波形复核）。**实测本库 6/6 全是漏检，真实停搏 0 次**（证据见 §1.2） |
| 心动过速/过缓负荷 | HR>100 / HR<50 的时间占比（按 NN 间期加权） |
| 频域 | Welch，插值 4 Hz，**窗长 256 点（64 s）、50% 重叠**（`nperseg` 无法从 neurokit2 透传，实测口径，见报告）；`LF 0.04–0.15 Hz`、`HF 0.15–0.40 Hz`、`VLF 0.0033–0.04 Hz`；**`normalize=False`**（否则功率不是 ms²） |
| 非线性 | `sample_entropy(m=2, r=0.2×SD)`；`DFA α1 4–16 拍`；逐 5 min 窗算后取中位数 |
| 不规则负荷（AF 代理） | 30 s 窗，`pNN50 ≥ 40%` 且 `CV_RR ≥ 10%` 且 `n_beats ≥ 20` 记为不规则 |
| 可用窗 | `nk_ecg_quality ≥ 0.7` 且 `flat_frac ≤ 0.05` 且 `invalid_frac = 0` 且 `n_beats ≥ 60` |

## 4. DuckDB 约定 —— **v3 已改写**

> ⚠️ **旧的 `nk2/out/ecg.duckdb` 与 `nk2/sql/*.sql` 已删除。**
> 原因：① 把 parquet 装进 `.duckdb` 会使文件膨胀到 256 MB 且含 132 MB 碎片，
> `CHECKPOINT`+`VACUUM` 回收 **0.0 MB**；② 单写多读会撞 `ConnectionException`；
> ③ VIEW 输出裸 `TIMESTAMP`（无时区），Grafana 当本地时间渲染，**面板差 8 小时**。

**新约定**：

* **DuckDB 只做进程内查询引擎，永不持久化成 master。** 连接用 `duckdb.connect()`（内存库）。
* 数据一律 `read_parquet('data/.../record_id=*/*.parquet', hive_partitioning=true)` 直读。
* **所有时间列必须是 tz-aware**（`TIMESTAMP(ms, tz=UTC)`），禁止裸 `TIMESTAMP`。
  会话时区设 `SET TimeZone='Asia/Shanghai'`，查询里可直接写 `TIMESTAMP '2026-10-18 00:00:00'`。
* 统一读写入口：`nk2/pipeline/lake.py` 的 `Lake` 类（`metrics()` / `events()` / `signal()` / `sql()`）。
* 一切查询**只读**；写入只通过 `ingest.py`(L0) / `build_events.py`(L1) / `build_metrics.py`(L2)。

## 5. 免责声明（固定口径，报告必须原样带上）
本流水线输出为**科研/工程指标，非医疗器械诊断结论**。单导 125 Hz 记录无法替代 12 导临床心电；
房颤/异位搏动相关指标是**筛查代理**，不能用于诊断。原始数据含个人健康信息，请勿外传。

## 6. v2 增补：早搏 / DC / AC / HRT

> ⚠️ **v3 裁决**：`dc_ac_global` / `dc_ac_hourly` / `hrt_global` / `hrt_beats` /
> `hrt_tachogram` / `prsa` 六张表**已删除**。原因（依据 `HRV临床共识调研报告.md` §6.3）：
>
> * **DC/AC**：PRSA 锚点靠"逐搏 RR 延长"判定，运动伪影直接制造假锚点；
>   睡眠期 DC 显著高于清醒期，24 h 非静息记录会被系统性压低，与 4.5/2.5 ms 阈值比较失去意义。
>   全部预后证据来自临床 Holter 队列，**可穿戴验证为零项**。
> * **HRT**：需 **≥5 个合格室早**，健康人多数日子算不出来；唯一一项运动条件下的
>   可行性研究结论为否定（*Sao Paulo Med J* 2022）。实测本数据 24 h 仅 11–27 个室早，
>   `hrt_verdict` 全部输出"分类不可靠（p≥0.05），不下结论"。
>
> 这不是精度不足，是**方法论类别错误**：用临床高危队列的阈值解释自由活动信号。
> 本节其余内容（早搏口径）仍然有效，`ectopy_*` 三张表保留。

### 6.1 新增表（同样 `record_id` 打头，列名即契约）

| 表 | 粒度 | 关键列 |
|---|---|---|
| `ectopy_beats.parquet` | 1 行/早搏 | `ectopic_index`(拍索引) `t_sec` `coupling_ms` `coupling_ratio` `pause_ms` `pause_ratio` `compensation_index` `compensation_type` `morph_corr` `ectopic_class`(`PAC_like`/`PVC_like`) `prominence_ratio` `artifact_suspect` `reliable` `qrs_width_ms` |
| `ectopy_global.parquet` | 长表指标 | 同 `hrv_global` 结构（`scope,metric,value,unit,method,n_used,note`） |
| `ectopy_hourly.parquet` | 1 行/小时 | `hour_index, n_beats, n_ectopic, n_pvc_like, n_pac_like, ectopic_burden_pct, mean_coupling_ratio` |
| `prsa.parquet` | 1 行/k | `k`(-5..5) `dc_prsa_ms` `ac_prsa_ms` |
| `dc_ac_global.parquet` / `dc_ac_hourly.parquet` | 长表 / 1 行/小时 | `dc,ac,dc_no_consecutive,ac_no_consecutive,dc_ac_ratio,...` / `hour_index,t_start_local,dc_ms,ac_ms,mean_hr_bpm` |
| `hrt_beats.parquet` | 1 行/合格室早 | `subset` `coupling_ms` `compensatory_ms` `rfi_ms` `coupling_ratio` `comp_ratio` `to_pct` `ts_ms_per_beat` `tt` **`rr_1`..`rr_15`**（自包含，可独立复算） |
| `hrt_global.parquet` | 长表（`dc_ac_global` 的 `hrt_` 子集） | 同上 |
| `hrt_tachogram.parquet` | 1 行/(subset,k) | `subset, rr_index(1..15), mean_rr_ms, n_vpc` |

### 6.2 早搏口径（`nk2/pipeline/ectopy.py`）
| 项 | 取值 |
|---|---|
| 候选 | `RR < 0.85 × 31 拍局部中位数` **且** `下一 RR > 1.10 × 同一局部中位数` |
| 提前量 | `coupling_ratio = coupling / 局部中位数` |
| 代偿 | `compensation_index = (coupling + pause) / (2 × 局部中位数)`；`full 0.90–1.10` / `partial 0.75–0.90` / `interpolated <0.75` |
| 形态 | QRS 模板相关 `morph_corr`（±120 ms 窗，模板=全体拍中位数，用 `corr≥0.90` 的拍重建）；`< 0.80` ⇒ `PVC_like`，否则 `PAC_like` |
| QRS 宽度 | 从清洗信号直接量（±150 ms 窗、阈值 20% 峰峰值、基线 ±250 ms 中位数），**不用 `ecg_delineate`**（其 Q/S 误检会给出假宽 QRS） |
| 伪差 | `prominence_ratio < 0.50` ⇒ `artifact_suspect=true`（噪声尖峰而非真早搏）；`reliable = not artifact_suspect` |
| 复合型 | 成对=2 连发；三联=3 连发；≥4 连发单独计；二联律=早搏与正常拍交替 ≥3 次 |

> **必须如实说明**：单导 125 Hz **不能**用 P 波区分房早/室早；`PAC_like/PVC_like` 是**形态学推断**。

### 6.3 DC / AC（`nk2/pipeline/dc_hrt.py`）
| 项 | 取值 |
|---|---|
| PRSA | 锚点=减速（`RR_i > RR_{i-1}`）或加速（`RR_i < RR_{i-1}`）；半窗 **L=5**；锚点所在整段 11 拍必须都是有效 NN |
| DC / AC | `DC = [X(0)+X(1)−X(−1)−X(−2)]/4`；AC 用加速锚点并取反号 |
| 敏感性 | 另出"剔除连续锚点"版本（`*_no_consecutive`） |
| 逐小时 | 每个整点小时单独算 DC/AC（锚点须落在该小时） |

### 6.4 HRT（同一脚本）**—— 口径是重中之重**
一个室早的序列固定为
```
preRRs(5) → couplRR(耦合间期) → compRR(代偿间期) → postRRs(15)
```
| 项 | 取值 |
|---|---|
| 过滤（Grimm 2003 / RHRT） | `RFI = mean(preRRs)`；`couplRR ≤ 0.80×RFI`；`compRR ≥ 1.20×RFI`；pre+post 共 20 个间期 ∈ [300, 2000] ms；且（与 RFI 偏差 ≤20%）或（与前一间期偏差 ≤200 ms）；窗口内不得有别的早搏 |
| **TO** | `TO = 100 × [(RR₁+RR₂)/2 − (RR₋₁+RR₋₂)/2] / [(RR₋₁+RR₋₂)/2]`，其中 **RR₁/RR₂ = postRRs 前两个**、**RR₋₁/RR₋₂ = preRRs 末两个**；**耦合间期与代偿间期都排除**。逐室早算后取均值/中位数 |
| **TS** | 对**平均 tachogram**（各室早 postRRs 先平均）在 15 点内任取 5 点回归，取**最大斜率**（ms/拍）；另出逐室早 TS 中位数 |
| **TT** | 最大斜率 5 点窗的起始位置（1-based, 1..11） |
| **nTS** | Hallstrom 2004：TS 先归一到 800 ms，再减 `0.02475×(15−2)^0.9449×(RMSSD/√n)` |
| 可靠性 | RHRT 式单侧 t 检验：TO vs 0（greater）、TS vs 2.5（less）；**p≥0.05 ⇒ 不可靠(NR)，不得给分类结论** |
| 分类 | HRT0（TO<0 且 TS>2.5）/ HRT1（一项异常）/ HRT2（都异常） |
| 样本量 | 有效室早 <20 ⇒ 标注"HRT 不可靠"；文献一般要求 ≥20（理想 ≥100） |
| 队列 | 主口径 = **纯规则扫描**（RHRT `vectorToHRT` 写法，全部心搏）；另有"形态学证实"与"检测器命中"两个对照子集 |

> ⚠️ **踩坑记录**：若把代偿间期当作 RR₁（即 `RR₁=compRR`），TO 会被系统性推到 **+37%** 量级
> （本数据：错误口径 +36.94% vs 正确 +0.72%），看起来"全部异常"——这是错的。
> 计划验证 `nk2/verify/verify_dc_hrt.py` 用回归测试锁死这一点。

### 6.5 图（`nk2/fig/`）
| 文件 | 内容 |
|---|---|
| `01`–`06` | 心率趋势 / Poincaré / RR 直方图 / 10 s 波形+R 峰 / 窗质量 / 窗级 HRV 分布 |
| `07`–`09` | 早搏散点（提前量 vs 代偿，标出伪差疑似）/ 早搏实例波形 / 逐小时早搏负荷 |
| `10`–`12` | PRSA 曲线(DC/AC) / HRT（逐室早 TO-TS 散点 + 平均 tachogram）/ 逐小时 DC-AC |

**时间轴一律用本地时间（UTC+8）**，横轴标签写明 `time (local, UTC+8)`；脚本从 `records.t0_local` 读取，不硬编码。

### 6.6 DuckDB 新视图
`v_ectopy`、`v_ectopy_hourly`、`v_ectopy_summary`、`v_hrt_beats`、`v_hrt_tachogram`、`v_prsa`、
**`v_metrics_all`**（`nk2_hrv` + `ectopy` + `dc_ac_hrt` 三源长表合并）、**`metrics_all_wide`**（179 列宽表）。

## 7. v3 增补：多记录（同一条流水线跑多条记录）

### 7.1 原则
* **所有表都有 `record_id`，多记录共存**；同一条记录重复跑是**幂等**的（写入时按 `record_id` 替换旧行，见
  `nk2/pipeline/store.py:merge_write`）。
* `samples.parquet` / `segments.parquet` / `records.parquet` / `rr_intervals` / `beats` /
  `hrv_windows` / `quality_windows` / `hrv_global` / `hr_hourly` / `ectopy_*` / `dc_ac_*` / `hrt_*` / `prsa`
  **一律合并写**，不再整表覆盖。
* **按记录分目录**，避免不同记录的中间产物互相覆盖：
  * 窗口缓存 `nk2/out/nk2/windows/<record_id>/wXXXXX.json`
  * 图 `nk2/fig/<record_id>/*.png`
  * CSV `nk2/metrics/<record_id>/*.csv`
* 脚本都要 `--record <id>`：**库里只有 1 条时可省略；多条时不指定就报错并列出候选**
  （`store.pick_record`）——绝不默默挑第一条。
* `records.source_path` 保存原始 `.dat` 路径，验证脚本据此自动找到源文件。

### 7.2 命令
```powershell
# 追加一条新记录（ETL 幂等，老记录不受影响）
py -3 nk2\pipeline\standardize.py "C:\path\to\R2026xxxxxxxxxx"

# 分析：先分窗（可 --shard 并行），再聚合出图
py -3 nk2\pipeline\nk2_analyze.py --record <id> --shard 0/6 --no-fig
py -3 nk2\pipeline\nk2_analyze.py --record <id> --aggregate-only
py -3 nk2\pipeline\ectopy.py --record <id>
py -3 nk2\pipeline\dc_hrt.py --record <id>

# 入库（读全部 parquet，天然多记录）
py -3 nk2\pipeline\build_duckdb.py

# 验收（逐记录）
py -3 nk2\pipeline\selftest_nk2.py                      # 逐记录一致性 + 全库对账
py -3 nk2\verify\verify_raw.py   --record <id>
py -3 nk2\verify\verify_peaks.py --record <id>
py -3 nk2\verify\verify_dc_hrt.py --record <id>
py -3 nk2\verify\vendor_crosscheck.py --record <id>     # 需要厂商 PDF 的那条记录

# 跨记录对比（本次新增）
py -3 nk2\pipeline\compare_records.py                   # 全部记录两两/多者对比
```

### 7.3 新增表
| 表 | 粒度 | 说明 |
|---|---|---|
| `compare_records.parquet` | **1 行/记录** | 跨记录对比宽表：时长、HR（均值/最小/持续最大）、SDNN/RMSSD/pNN50/SD1/SD2、LF/HF、HFnu、DC/AC、样本熵、DFAα1、早搏、`isolated_short_rr`、**心率区间占比 `zone_*`**、窗级 `spearman_rmssd_vs_hr` |

### 7.4 已知限制
* `merge_write` 是 O(全表) 重写：记录很多（几十条 24 h）时应改成"每记录一个 parquet + `read_parquet(union_by_name)`"。
* 多记录下 `hrv_global` 是**跨记录重名**的长表 ⇒ 取指标必须先按 `record_id`（必要时再按 `scope`）过滤，
  否则 `dict(zip(metric, value))` 会互相覆盖（本轮 selftest 就踩过这个坑）。
