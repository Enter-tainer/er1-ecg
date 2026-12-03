# Cloudflare 云原生改造：架构与契约（v1）

> 本文是 Cloudflare 云原生改造的共享契约。
> 本文件是本次改造的**唯一共享契约**：目录、键名、表名、列名、ABI、编码参数以本文为准。
> 与 `nk2/SPEC.md` 冲突时，本地数据湖仍以 `nk2/SPEC.md` 为准；云端以本文为准。

## 1. 形态（已定，不再讨论）

```
线缆拷贝 R*.dat ──拖进网页──► 浏览器 Rust/WASM
                                 ├─ 解码 ER1 .dat → ADC 样本
                                 ├─ 检 R 峰 → RR 间期
                                 ├─ 算 metrics（L2）
                                 └─ 写 parquet（L0/L1/L2 共 6 个对象）
                                        │
                                        │ PUT（同源，CF Access 拦住）
                                        ▼
                                 Worker ──► R2（唯一事实来源，parquet 自解释）
                                        └─► D1（纯 catalog，几千行，不随数据增长）
                                        │
看板 ◄── DuckDB-WASM 读 R2 parquet ◄────┘
```

**用户明确否决的（不要再提）**：

| 否决项 | 原因 |
|---|---|
| 原始 `.dat` 也传 R2 当重算路径 | 「太大了」。L0 parquet 就是唯一存档，原始 `.dat` 不进云 |
| 把 iOS 的 C 核编译成 WASM | 「不太好搞吧，我喜欢 rust，我们用 rust 吧」 |
| 换掉现有画图库 | 「画图库就不用改了，还用之前的」→ **ECharts** |
| index 存 JSON / 存全局 parquet | 「还是要存一个 index 的，这个就用 d1，听我的，你别发明了」 |
| 把 RR 或波形塞进 D1 | 见 §7 的实测数据 |

## 2. 仓库结构

```
rust/
  ecg-core/            # 核心库：解码 + 峰值 + RR + 指标 + parquet 写出
    src/lib.rs         # 模块声明 + 对外 API
    src/types.rs       # 共享类型（唯一真相）
    src/decode.rs      # ER1 .dat → ADC
    src/rpeak.rs       # 峰值检测（移植自 ios/core/rpeak.c，已验证）
    src/rr.rs          # 峰 → RR/心率 + NN 滤波 + 滑动中位数
    src/metrics.rs     # L2 指标表
    src/parquet_out.rs # 6 张表的 parquet 序列化
    src/wasm.rs        # wasm-bindgen 边界
    tests/             # golden 对账
  ecg-cli/             # 原生二进制：本地 .dat → parquet 目录（回刷 R2 用）
cf/
  worker/              # Cloudflare Worker（TS）
    wrangler.toml
    schema.sql         # D1 DDL
    src/index.ts       # 路由
    src/auth.ts        # CF Access JWT 校验
    src/catalog.ts     # D1 读写
    src/objects.ts     # R2 读写 + Range 代理
  web/                 # 前端（Vite + TS，无框架）
    index.html         # 看板
    upload.html        # 拖拽入库
    src/
webble/                # 保留：BLE 实时预览（不改）
nk2/                   # 保留：本地 Python 流水线（做为对照真值）
```

## 3. R2 对象布局

沿用本地数据湖的 hive 形态，**文件名固定**（`part-00000` 是 pyarrow 常量，不是分片，云端不要学）：

```
data/signal/record_id=<RID>/data.ecgl0                     L0 波形（自研 ECGL0 容器，不是 parquet）
data/events/record_id=<RID>/data.parquet                    L1 峰/RR
data/metrics/hr_1min/record_id=<RID>/data.parquet
data/metrics/hrv_5min/record_id=<RID>/data.parquet
data/metrics/hourly/record_id=<RID>/data.parquet
data/metrics/record_summary/record_id=<RID>/data.parquet
data/metrics/daily/data.parquet                             跨记录日表（唯一可变对象、唯一无 hive 分区）
```

> **signal 为什么不是 parquet**：L0 是唯一需要「按窗口随机访问」的层，而 ADC 列经
> `DELTA_BINARY_PACKED` 后已近乎不可压（≈10.34 bit/点），parquet+zstd 的压缩比封顶在
> 1.27 B/点。ECGL0 用模型化上下文算术编码做到 **0.63~0.69 B/点（≈1.9×）**，且原生支持
> 解码任意窗口（30 s 窗口中位 **7.6 ms**，比 DuckDB 查 parquet 的 28.6 ms 快 3.8×）。
> events 与 4 张 metrics 体积小、列多、要 SQL 聚合，继续用 parquet 更划算。
>
> 容器格式与层名**绑定**：`signal` 只能 `.ecgl0`、其余只能 `.parquet`，
> Worker 的 `parseObjectKey` 用两条独立正则强制这一点（写错直接 400，不会静默错位）。
> **daily 为什么没有 hive 分区**：`record_id=*` 不是合法的对象键段；而且 daily 表本身
> 就没有 `record_id` 列，套一层分区只会让 DuckDB 推出一个恒为 NULL 的误导性分区列。
> 所以 daily 直接 `data/metrics/daily/data.parquet`，前端按 catalog 里的 `tbl='daily'` 找对象。

* `<RID>` = `RYYYYMMDDHHMMSS`（与本地一致）。
* **`record_id` 列不在 parquet 文件里**，是 DuckDB 从路径的 `record_id=.../` 目录名
 蜜蜂式推出来的。所以 `GET /f/<key>` 代理**必须原样保留这级目录**，前端注册虚拟文件名
 也要用同一个 key，否则 `record_id` 列会凭空消失（多条记录混查时会串）。
* 对象不可变：写入后不覆盖，除非 `formula_version` 变化 → 新键里带版本（见 §12.3）。
* `Cache-Control: private, max-age=31536000, immutable`。
* **不写** `_manifest.json` / `_batch.json` 这类侧车 JSON 到数据前缀（历史遗留问题，云端不再重复）。

## 4. D1 schema

`records` 一行一条记录，`files` 一行一个 R2 对象。DDL 见 `cf/worker/schema.sql`（由 `scripts/catalog/schema.sql` 演进）。

要点：
* `files.key` = R2 键（不含域名），`files.layer` ∈ `signal|events|metrics`。
* `records.published_at` NOT NULL ⇒ 有值才可见（原子发布）。
* 一次入库在**一个事务**里提交（`DELETE FROM files WHERE record_id=?` + INSERT + upsert records）。

## 5. Worker API 契约

全部挂在 CF Access 之后（同源 Cookie）。`/f/*` 走只读代理，其余为 API。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/records` | 记录列表（D1），支持 `?limit=&offset=` |
| `GET` | `/api/records/:rid` | 单条记录 + 其 `files[]` |
| `PUT` | `/api/obj/:key` | 写 R2（stream 转发到 R2 binding，body 不限 CPU） |
| `POST` | `/api/records/:rid/commit` | 提交 catalog（单事务），body 见下 |
| `DELETE` | `/api/records/:rid` | 删记录（先删 R2 对象，再删 D1 行） |
| `GET` | `/f/*` | R2 Range 代理：`Accept-Ranges`、`206`、`Content-Range` |

`POST /api/records/:rid/commit` body：

```json
{
  "record": { "rid": "...", "t0": "2026-10-27T14:38:33Z", "t_end": "...", "n_samples": 10758750,
              "duration_h": 23.9, "n_valid": 10757000, "valid_pct": 99.98, "n_rr": 108900,
              "n_nn": 105000, "mean_sqi": 0.93, "signal_version": "l0-1", "events_version": "rus1.0",
              "metrics_version": "rus1.0", "source": "web-wasm" },
  "files": [ { "key": "data/signal/record_id=R.../data.ecgl0", "layer": "signal",
               "tbl": "signal", "rows": 10758750, "bytes": 13980000,
               "t0": "...", "t_end": "...", "version": "l0-1", "etag": "..." } ]
}
```

上传顺序：先 `PUT /api/obj/*` 全部成功，再 `commit`。commit 失败留孤儿对象（无害，后续 GC）。

## 6. Rust WASM ABI

`rust/ecg-core` 同时产出：原生 `rlib`（给 `ecg-cli` 和测试）与 `wasm-bindgen` 模块（给浏览器）。
原生路径必须能用 `cargo test` 跑通全部 golden 对账。

**已实现并验证可编译的 ABI**（前端按这个写，不要再按别的版本写）：

```js
import init, { decodeDat, r2Key } from './wasm/ecg_core.js';
await init();

const rec   = decodeDat(bytes, 'R20261027223833');  // -> WasmRecord（句柄）
rec.rid;          // string
rec.t0UnixMs;     // number（Unix 毫秒）
rec.nSamples;     // number
rec.nValid;       // number
rec.adc;          // Int16Array（拷贝）
rec.mvArray();    // Float32Array（首次调用时计算并缓存）

const peaks = rec.detectPeaks();      // -> WasmPeaks（句柄）
peaks.indexes;    // Uint32Array
peaks.fracs;      // Float32Array（亚采样小数 ±0.5）
peaks.len;

const files = rec.buildParquet(peaks);  // -> Map<tableName, Uint8Array>
const meta  = JSON.parse(rec.summaryJson(peaks));  // catalog 的 record 字段

r2Key('signal', rec.rid);  // -> 'data/signal/record_id=.../data.ecgl0'
```

设计要点（为什么不是"传数组进函数"）：
* **1080 万采样只跨一次边界**：`Record`/`Peaks` 是句柄，波形不会在 JS↔WASM 之间来回拷。
* **catalog 的数字由 Rust 算**：`summaryJson()` 直接产出可 POST 给 Worker `/commit` 的
  `record` 字段，避免 JS 里再算一遍导致口径漂移。
* **R2 键由 Rust 生成**：`r2Key()` 与 catalog 侧共用同一份 `types::r2_key`，不会写歪。

构建（已验证）：
```powershell
pwsh -File rust/build-wasm.ps1                      # 默认输出 cf/web/src/wasm
pwsh -File rust/build-wasm.ps1 -OutDir ../.tmp/wasm-out
```
实测：stub 阶段 51 KB；接上真实 parquet 写出后预计 2–4 MB（zstd 占大头），可接受。


## 7. 编码契约

分两套，因为 signal 已经不是 parquet：

### 7.1 signal（ECGL0 容器）

| 项 | 值 |
|---|---|
| 容器 | `ECGL0\0\0\0` magic + 72 B 头 + 块索引 + 算术编码块 |
| 版本 | 头里 `version=2`；`model_id=3` |
| 配置 | **只能**走 `l0::encode_record_signal`（内部 `L0Config::auto_for(n)`） |
| 锚点 | `beats.beats[].peak_index`（样本下标），**不做**时间→下标换算 |
| 体积基准 | ≤ 0.75 B/点（14 条实测 0.63~0.69）；超了说明模型/上下文退化 |
| 窗口访问 | `decode_l0_window(buf, start, len)`，与全量解码逐点一致 |

> `auto_for` 是浏览器与 CLI 产出**相同字节**的前提：`< 100 万样本` 时 `phase_bins=0`。
> 曾经 `wasm.rs` 用 `L0Config::default()`（bins=16）而 CLI 用 `auto_for`（bins=0），
> 短记录上两边产出不同字节 —— 现在两边都只调 `encode_record_signal`，没有第二份配置。

### 7.2 events / metrics（parquet，与 `nk2/SPEC.md` §1.1 对齐）

| 项 | 值 |
|---|---|
| compression | ZSTD **level 3**（云端；本地 Python 湖仍是 9，见 §15.2） |
| dictionary | **关闭** |
| 整数列 | `DELTA_BINARY_PACKED` |
| 体积基准 | ≤ 1.3 B/点 / 见各表 |
| row group | 20 分钟（≈15 万样本） |

> **level 不是契约的一部分**：parquet 不记录压缩级别，只有 codec / encoding / schema /
> row group 进元数据。所以云端 3、本地 9 并存不会让两边数据"不可比"，
> 差异只有文件大小 0.08%。选 3 的理由与实测见 §15.2。

| 项 | 值 |
|---|---|
| compression | ZSTD **level 3**（云端；本地 Python 湖仍是 9，见 §15.2） |
| dictionary | **关闭** |
| `ts` / `adc` 等整数列 | `DELTA_BINARY_PACKED` |
| 体积基准 | L0 ≤ 1.3 B/点（本 writer 实测 1.2685）；超过就是编码参数丢了 |
| row group | 按 20 分钟切（≈15 万样本），保证看板按需只拉几十 KB |

> **level 不是契约的一部分**：parquet 不记录压缩级别，只有 codec / encoding / schema /
> row group 进元数据。所以云端 3、本地 9 并存不会让两边数据"不可比"，
> 差异只有文件大小 0.08%。选 3 的理由与实测见 §15.2。

版本字符串：
* `signal_version = "l0-1"`（L0 编码/语义版本）
* `events_version = "rus1.0"`（Rust 峰值+节拍）
* `metrics_version = "rus1.0"`（Rust 指标公式）

> 云端产出的数字必须带 `formula_version`，否则与本地 Python 产出的数字无法区分，看板会静默混用两套口径。

## 8. 指标范围（MVP 子集）

Rust 首版**只覆盖看板要用的列**，其余列写出 NULL（列存在、名/序/类型与 `data/` 一致），后续补齐。

> **口径以 `data/` 下实际 parquet 为准，不以本表为准。** 本表是范围说明，不是 schema 定义。
> （§8 初版把 `hourly.usable` 写进来是错的，`hourly` 没有这一列。）

| 表 | MVP 覆盖 | 写 NULL |
|---|---|---|
| `signal` | 全部 3 列（`ts`/`adc`/`valid`） | — |
| `events` | `r_peak_ts`/`r_peak_index`/`r_peak_frac`/`rr_ms`/`is_nn`/`quality`/`rr_ratio_local`/`artifact_suspect`/`missed_beat_suspect`/版本列 | `morph_corr`/`prominence_ratio`/`qrs_width_ms`/`ectopic_class`/`ectopic_rule`/`ectopic_reliable` |
| `hr_1min` | 全部 | — |
| `hrv_5min` | `n_beats`/`n_nn`/`mean_sqi`/`artifact_frac`/`mean_hr`/`min_hr`/`max_hr`/`sdnn`/`rmssd`/`mean_nn`/`pnn50`/`sd1`/`sd2`/`sd1_sd2`/`poincare_ellipse_area`/`tp`/`vlf`/`lf`/`hf`/`lf_nu`/`hf_nu`/`lf_hf`/**`dfa_a1`/`dfa_a2`/`dc_ms`/`ac_ms`**/`usable` | `ulf_ms2`/`prsa_n_anchor`/`f_slope`/`sampen`/`pip`/`ials`/`pss`/`pas`/`dr2`/`dr4`/`dr8` |
| `hourly` | `n_beats`/`mean_hr`/`min_hr`/`max_hr`/`mean_sqi`/`artifact_frac`/`sdnn`/`rmssd`/`pnn50`/`hti`/`tinn`/`tachycardia_burden_pct`/`bradycardia_burden_pct`/`rr_gt2s_count`/`pause_count_gt2s`/`pause_count_gt3s`/`missed_beat_suspect_count` | 全部 `rsp_*`、全部 ectopic 派生列（`couplets`/`triplets`/`nsvt`/`bigeminy_runs`/`pvc_burden_pct`/`pac_burden_pct`/`ectopic_*`）、全部 `hrt_*`/`n_vpcs`/`to_pct`/`ts_ms_per_beat`/`tt`、`irregular_*` |
| `record_summary` | 上述的汇总 + `sdann`/`sdnn_index`/`n_5min_segments` + `irregular_*`（按 Python 口径算） | 全部 `hrt_*`、`rsp` 相关、ectopic 派生列 |

> **`hourly` 的 `irregular_*` 与 `record_summary` 的 `irregular_*` 口径不同步是有意的**：
> 前者写 NULL，后者有值。看板若跨表读必须知道这一点，否则会误判成数据缺失。

### 8.1 为什么形态学/早搏不进浏览器 MVP

早搏分类（`morph_corr`、`ectopic_class`…）必须**回读 L0 波形**做模板相关 + QRS 宽度 + 突出度，
对应 `nk2/pipeline/features.py` + `ectopy.py` 共 655 行。它不进浏览器不是因为难，是因为**分层**：

```
浏览器（快）：解码 → 峰值 → RR → 时域/频域/DFA/DC-AC → 写 parquet      ← 秒级，入库路径
富化层（慢）：读 R2 的 parquet → 形态学/早搏/呼吸/HRT → 写【新增表】    ← 可离线重跑，不重写上面的表
```

因此：
* 浏览器写的表里，形态学列一律 NULL。
* 富化层**只新增表**，不重写浏览器写的表 —— 这样就不需要"版本化键名 + 原子切换"那套复杂度。
* `Beat` 现在**不加**形态学字段（回读波形的富化层自己另立类型），避免提前发明用不上的抽象。
* 代价要说清：**新入库的记录，早搏相关列是空的**；历史 14 条记录里 Python 算过的值仍在。
  看板必须能区分"没有数据"和"算出来是 0"。


## 9. 验证策略

1. **峰值检测**：拿 `ios/core/tests/golden/*.samples.txt` + `*.rr.txt` 做 golden 对账，
   要求与 C 核（已验证对 Python 最大 |ΔRR| ≈ 1.2e-5 ms）**逐位一致或 ≤1e-4 ms**。
2. **指标**：把同一串 RR 同时喂给 Python `nk2/pipeline/metrics.py` 和 Rust，比较每个标量。
3. **端到端**：`ecg-cli` 对 `inbox/` 里的真实 `.dat` 产出一套 parquet，
   用 DuckDB 读回，与 `data/` 里 Python 产出对比行数/量级（不要求数值全等，口径不同）。
4. **parquet 编码**：读回文件校验 `compression == ZSTD`、`dictionary == false`，并核对 B/点。

## 11. 阶段

* **P0 底座**：契约 + 骨架 + wasm/zstd 可行性✅
* **P1 计算**：decode/rpeak/rr → metrics → parquet 写出（rust-signal、rust-metrics）
* **P2 服务**：Worker + D1 + CF Access + Range 代理（cf-worker）
* **P3 前端**：拖拽入库页 + 看板页（cf-web）
* **P4 集成**：一条真实 `.dat` 从拖进网页到看板出图，全链路打通

## 12. 已知缺口（MVP 不覆盖，别以为是 bug）

1. **`metrics/daily` 谁生成**：跨记录日表需要**全部**记录的 events，浏览器在入库时算不了。
   MVP 做法：保留本地/CI 的 Python 作业，从 R2 拉 parquet → 跑 `build_daily` → 写回
   `data/metrics/daily/record_id=*/data.parquet`。**不做 Worker 端日表计算。**
   这是整个方案里唯一需要"后台批处理"的东西，也是唯一可变的 R2 对象。
2. **形态学 / 早搏 / 呼吸 / HRT 富化层**：见 §8.1。新入库记录的这些列是空的。
3. **对象版本化键名**：当前设计下浏览器写的对象一律不可变；富化层只**新增表**，
   不重写已有表，所以暂时不需要 `/v{formula_version}/` 那种版本化键。
   哪天必须原地重写某个表，就得先补版本化键 + catalog 原子切换。
4. **仓库还没有 commit / CI**：`git master` 零提交。要上 GitHub Actions 得先建基线提交。
5. **部署必须人工做的一次性动作**（代码里没写死，靠 `wrangler.toml` + secret）：
   建 R2 bucket、建 D1 database 并 `d1 execute schema.sql`、建 Access application 拿 `AUD`，
   `wrangler secret put` 写入 team domain / AUD。这些**我无法替你完成**，需要你的 CF 账号。
6. **duckdb-wasm 的 `.wasm` 不能走 Workers 静态资源**（实测硬限制）：
   Workers `[assets]` 单文件上限 **25 MiB**，而 `@duckdb/duckdb-wasm@1.32.0` 的三个 bundle 是
   `eh` 32.66 / `coi` 32.39 / `mvp` 37.54 MiB，**全部超限**，换版本也压不下去。
   因此 duckdb 的 wasm **从 R2 走同源代理**：`GET /f/assets/wasm/duckdb-eh.wasm`
   （`Accept-Ranges`、`Content-Type: application/wasm`、`immutable` 缓存）。
   这是**部署必需步骤**，不是可选优化：`wrangler r2 object put <bucket>/assets/wasm/duckdb-eh.wasm`。
   选这个方案而不是外部 CDN，是为了守住"所有资源同源"这个鉴权前提（CF Access Cookie 才生效）。
7. **浏览器端的巨量依赖**：duckdb-wasm 首次加载约 32 MB（之后走 `immutable` 缓存）。
   如果以后觉得太重，替代路径是 `hyparquet`（纯 JS parquet 读取，几十 KB），
   代价是失去 SQL、要重写 `duck.ts` 与看板查询层。**现在不改**，先把链路跑通。
8. **已知小 bug（前端已规避，Worker 待修）**：`GET /api/records?limit=500` 返回 HTTP 500
   （`limit=1` 正常）。前端已把默认值降到 100，但 Worker 侧应给上限（如 400）并截断，不要 500。
9. **本机 wrangler dev 的 R2 里 `data/metrics/daily/data.parquet` 是 3000 B 的占位假文件**，
   DuckDB 读它会报 `Footer length error`。真对象 66 KB，重新 publish 即可。
   注意同一实例里 `bytes=-4` 的后缀 Range 是对的（`206 ... bytes 2996-2999/3000`），
   所以这是**数据问题不是代理 bug**，排查时别搞错方向。

## 13. 本机无法验证、必须部署后确认的清单

按重要性排序，**这些都不能靠"应该可以"过关**：

1. ~~`wrangler deploy --dry-run` 不再报 `Asset too large`~~ ✅ **已验证通过（2026-10-30）**：
   ```
   ✨ Read 12 files from the assets directory cf\web\dist
   Total Upload: 37.87 KiB / gzip: 10.71 KiB
   --dry-run: exiting now.
   ```
   说明把 duckdb 的 32 MB wasm 移出 `dist` 之后，Workers 的静态资源体积校验确实过了。
   （生产 `DEV_NO_AUTH = "0"`，`[vars]` 里的 Access 配置仍是占位值。）
2. `GET /f/assets/wasm/duckdb-eh.wasm` **真的从真 R2 取到**（本机 miniflare 的 R2 里有，
   已用 `publish_d1.py --wasm --wasm-verify-url` 验过 HEAD 长度 34,242,586 与 wasm magic，但真桶尚未上传）。
3. 对**真 Cloudflare** 的写入（本机跑的是 workerd + miniflare，R2/D1 语义一致但实例不同）。
4. **CF Access 的真实 JWT 校验**：本机用 `DEV_NO_AUTH=1` 绕过，真 `POLICY_AUD`/JWKS 未验过。
5. D1 `records`/`files` 与真 R2 对象的对账（`publish_d1.py --verify` 本地已过 14 记录/85 行）。


## 14. 全量验收：一条命令

```powershell
pwsh -File scripts/cloud/verify_all.ps1
# -SkipBrowser 跳过浏览器（无 Chrome）
# -SkipWorker  只跑 Rust 侧
```

它会自己起 `wrangler dev`、跑完再收工，7 步全过才 exit 0：

| # | 步骤 | 脚本 | 实测耗时 |
|---|---|---|---|
| 1 | Rust 51 个测试 | `cargo test --release` | 1.3 s |
| 2 | Rust 产出 vs Python 数据湖（schema 逐列 + adc 逐点 + 编码） | `e2e_check.py` | 5.5 s |
| 3 | wasm 路径 vs 原生路径（全表数值一致） | `wasm_smoke.mjs` + `compare_native_wasm.py` | 7.8 s |
| 4 | **CF Access 鉴权 38 个用例**（安全边界） | `cf/worker/test/auth.mjs` | 0.2 s |
| 5 | 真实 Worker 全链路（上传→R2→D1→读回→Range→DuckDB over HTTP→幂等） | `worker_e2e.py` | 1.1 s |
| 6 | 浏览器入库（真 `.dat` → 真 R2/D1） | `browser_upload.mjs`（CDP） | 5.7 s |
| 7 | 浏览器看板（DuckDB-WASM + ECharts，打真 Worker） | `browser_probe.mjs`（CDP） | 65 s |

合计约 **87 秒**。CI 见 `.github/workflows/verify.yml`（跑 1、4 + wasm32 编译 + 前端 build；
2、3、5、6、7 依赖本地 `data/`、`Downloads/*.dat`、wrangler 与 Chrome，不进 CI）。

### 14.0 CF Access 鉴权：38 个用例（本机可完全验证，不需要真 Access）

`cf/worker/test/auth.mjs` 用 `node:crypto` 现生成 RSA 密钥、把全局 `fetch` 打桩喂 JWKS，
直接跑真实的 `src/auth.ts`（Node 24 类型擦除，`import "../src/auth.ts"`）。覆盖：

| 类别 | 用例 |
|---|---|
| 配置 | 占位值/空值/非 https 的 `ACCESS_TEAM_DOMAIN`、占位 `POLICY_AUD`、JWKS 拉取失败（503） |
| 正常 | 合法 JWT、`aud` 为数组或字符串、`exp` 过期但在 60 s 偏移内仍通过 |
| 结构 | 缺头、两段/四段、header 非 base64url JSON、超长（>8192） |
| **算法** | `alg=none` / `HS256` / `RS512` **必须拒绝**（防 alg 混淆攻击） |
| kid | 缺 kid、未知 kid（缓存已热时限速不重取） |
| 签名 | 另一把私钥签、篡改 payload |
| 时间 | `exp` 过期、缺 `exp`、`nbf` 在未来 |
| iss/aud | iss 非本 team、aud 不匹配、aud 缺失、多 aud 含本应用 |
| **绕过开关** | 回环 + `DEV_NO_AUTH=1` 放行（dev=true）；**公网 host + `DEV_NO_AUTH=1` 必须仍 401**；`127.0.0.1.evil.com` 这类 lookalike 必须仍 401 |
| 缓存 | 第二次校验不重复拉 JWKS |

> 为什么必须单独测这一层：之前**所有**本地验证都用 `DEV_NO_AUTH=1` 绕过了鉴权，
> 也就是 `auth.ts` 从未真正执行。它是整个系统唯一的安全边界，一个 bug 的后果是
> 「全站 401 打不开」或者更糟「谁都进得来」。

### 14.1 本机已验证到的边界（不要再怀疑这些）

- 浏览器里 **5 个 canvas 全部渲染出内容**（按像素带统计非白像素：5791/366/336/421/56653）。
- 看板自检面板实测：`hr_1min 1,403 行` / `daily 11 行 109 列` / `signal 10,511,250 行` /
  **30 s 窗口查询 3,750 行、52 ms**（证明是 Range 选择性读，不是整文件下载）。
- **完整 24 小时记录（11.54 MB）在浏览器里入库成功，2.42 秒**（zstd-3；zstd-9 时是 5.2 秒）：
  `n_samples=10,758,750 n_rr=109,267 n_nn=109,170 mean_sqi=0.955392`，
  `signal = 14,046,914 B` 与原生/Node 路径**字节级相同**，6 个对象齐全，零异常。
  （1075 万采样 → mV 数组 43 MB 的浏览器内存压力实测没问题。）
- 小记录（0.20 MB / 191,250 点）入库 **1.0 秒**。


### 14.2 这一轮抓到的集成 bug（教训）

**症状**：入库页 6 次 PUT 全成功，但 `commit` 返回
`HTTP 400 files[0].tbl 对 signal 层必须为 null`。

**根因**：`tbl` 的语义是「L2 metrics 的子表名」。`data/signal/...` 与 `data/events/...`
是整层一张表、**没有子表**，所以必须发 `null`；只有 `data/metrics/hr_1min/...` 才发 `hr_1min`。
前端 `fileEntry()` 无条件发 `tbl: table`，而 cf-worker 只兼容了 `""` 和 `null`、没兼容 `"signal"`。
两边各自的测试都过，只有真正连起来跑才暴露。

**为什么只有这轮能发现**：上一轮前端打的是「假 dev API」（只记字节数），
`commit` 的校验逻辑根本没被执行。**这就是"两边分别测过"不足以称为集成的证据。**

**修复**：`cf/web/src/api.ts` 的 `CommitFile.tbl` 类型改成 `string | null`，
`upload.ts` 改为 `tbl: layerOf(table) === 'metrics' ? table : null`。
顺带把 `events` 的 `rows` 填成 `n_rr`（之前一律 null）。

## 15. 性能实测（2026-10-30，zstd-3 定案后）

### 15.0 先修测量工具：`bench_stages` 第一版是错的

第一版逐表计时用的是 `write_table(name, rec, beats)` —— 而它内部每次都调
`compute(beats)`，也就是**为每一张表重算全部 4 张指标表（约 210 ms × 6）**。
结果把 parquet 占比算成了 75%，把 24 h 记录的总耗时算成 4.0 s，**全部偏高**。

修正：把 `write_table_inner` 公开（接受已算好的 `MetricsTables`），bench 改成
"compute 一次 → 逐表写"；并在 `write_table` 上加了"别在循环里用它计时"的警告。

> 教训：**测量工具本身要先被验证**。这个 bug 让我得出了"瓶颈是 zstd"的正确方向，
> 但错误的幅度（75% vs 真实 39%）会误导优化优先级——如果照着 75% 去死磕压缩，
> 就会忽略真正的头号开销。
>
> 顺带：环境噪声也会骗人。同一份代码连跑，`parquet:record_summary` 稳定 213 ms，
> 看到"11 KB 的表花 213 ms"就该怀疑口径，而不是去优化它。

### 15.1 Rust 分阶段耗时（24h 记录，10,758,750 采样 / 11.54 MB `.dat`，release 单线程）

`cargo run --release -p ecg-core --example bench_stages -- <dat>` 可复跑（已修正）。

| 阶段 | 耗时 | 占比 |
|---|---|---|
| 读文件 | 2.6 ms | — |
| decode（`.dat` → adc） | 38 ms | 3% |
| adc → mV（f32） | 8.2 ms | 1% |
| **R 峰检测**（109,268 拍） | **533 ms** | **40%** |
| RR / NN / 质量标记 | 16 ms | 1% |
| **指标计算（4 张表）** | **212 ms** | **16%** |
| parquet:signal（14.05 MB） | 449 ms | 34% |
| parquet:events（1.87 MB） | 46 ms | 3% |
| parquet:其余 4 张表（108 KB 合计） | 21 ms | 2% |
| **合计** | **1,326 ms** | |

吞吐 ≈ **813 万样本/秒**、8.3 万拍/秒、**65,033 倍实时**。

> **瓶颈换人了**：zstd-9 时代 parquet 编码占 78%；降到 3 之后，
> **R 峰检测成了最大单项（40%）**，parquet 退到 39%，指标计算 16%。
> 下一步要提速度，该优化的是检峰算法，不是压缩。

### 15.2 zstd level 的三档实测（同一 24 h 记录）

| level | signal 体积 | signal 编码 | parquet 合计 | 全流程总计 | 吞吐 |
|---|---|---|---|---|---|
| 1 | 14,062,168 B | 238 ms | 278 ms | 1,089 ms | 988 万/秒 |
| **3（现契约）** | **14,046,914 B** | **423 ms** | **491 ms** | **1,304 ms** | **825 万/秒** |
| 9（旧契约） | 14,035,844 B | 2,650 ms | 3,047 ms | 3,862 ms | 279 万/秒 |

- level 3 比 level 9 **快 2.96×，体积只大 0.079%**（14 MB 里 11 KB）。
- 原因：ADC 边际熵约 8.6 bit，本身就近乎不可压缩；高 level 找不到额外冗余，纯烧 CPU。
- level 1 还能再快 1.2×，但体积再涨 0.11%，且省下的绝对值只有 215 ms —— 不值得再降。

**定案：云端用 3。** 本地 Python 湖（`nk2/SPEC.md` §1.1）**仍是 9**：
离线批处理没有延迟压力，没必要动已经验证过的基准。

这不破坏"两端对齐"：parquet **不记录压缩级别**，元数据里只有 codec（`ZSTD`）、
encoding、schema、row group —— 这几项两端完全一致，DuckDB 读法、查询计划、
列类型都没区别，唯一可观察差异是文件大小（0.08%）。
体积基准仍然成立：本 writer 用真实 ADC 重编码实测 **1.2685 B/点**（阈值 ≤1.3）。

**现成的实证**：改动后本地 R2 是**混存**状态 —— 13 条旧记录是 level-9 写的，
重新入库的 24 h 记录是 level-3 写的。`verify_all` 第 7 步的看板把它们一起查、
一起画，`DuckDB-WASM` 没有任何差异或报错。这就是"level 不进契约"最直接的证据。

### 15.3 与 Python（neurokit2）对比同一件事

同一 24h 记录、同一份数据，做"检 R 峰"：

| | 耗时 |
|---|---|
| Python `nk.ecg_clean` + `nk.ecg_peaks` | 357 + 1,768 = **2,125 ms** |
| Rust `detect_rpeaks` | **533 ms**（**4.0×** 快） |
| 含数据装载（Python 读 parquet 481 ms / Rust 解 `.dat` 38 ms） | 2,606 vs 571 ms（**4.6×**） |

注：两者算法不同（Rust 移植自已验证的 Pan–Tompkins 变体，Python 用 neurokit2），
峰数 109,268 vs 108,923（差 0.3%），所以只比**耗时**，不比数值。

### 15.4 浏览器（wasm）真实入库

页内 `performance.now()` 实测，24 h 记录（11.54 MB / 1075 万采样）：

| 阶段 | 耗时 |
|---|---|
| 读文件 | ~30 ms |
| decode | 49–79 ms |
| R 峰检测（109,268 拍） | 1,021–1,213 ms |
| **生成 6 张 parquet（共 15.29 MB）** | **573–654 ms** |
| 6 次 PUT + commit | ~780 ms |
| **端到端** | **2.42 s**（两次独立测量毫秒级一致） |

对比 zstd-9 时代：parquet 生成 1,822–1,925 ms、端到端 **5.2 s**。
**降 level 后 parquet 生成快 2.9×，端到端 5.2 s → 2.42 s（2.15×）。**

wasm 与原生产出仍然**字节级相同**：两边 `signal` 都是 **14,046,914 B**。

## 16. UI dogfood 结果

完整报告（含截图与录屏）：`dogfood-output/report.md`。7 条发现，**6 条已修**、1 条撤回：

| # | 问题 | 级别 | 状态 |
|---|---|---|---|
| 001 | 记录清单 3 列（mean_hr/min_hr/max_hr）永远为空——catalog 里根本没这三个字段 | medium | ✅ 已修（去掉这三列，只留 catalog 真有字段） |
| 002 | 单日五联图默认选到记录的后一天，两天数据量差 25× 无提示 | low | ✅ 已修（选项标点数、默认选最全那天） |
| 003 | 夜间时间线标签写理论夜窗，早于记录起点 | low | ✅ 已修（改显示"实际覆盖"） |
| 004 | 记录不覆盖夜间时仍渲染两张空图、无提示 | medium | ✅ 已修（明确空状态文案） |
| 005 | **切换记录后「中心时刻」不更新**，除默认记录外都读不到波形 | **high** | ✅ 已修（按记录重置到 t0+min(1h,跨度/2)） |
| 006 | 文件内容非法时报英文 DOMException | ~~high~~ **撤回** | ❌ 误报：是我给 CDP 传了**相对路径**导致的伪影；用绝对路径后应用正确显示 `尾部 magic 错误: 0x…（期望 0xA55A0438）`。仅剩「失败 · 失败」重复拼接，已修 |
| 007 | ECG 波形 canvas 不随窗口尺寸重绘（backing store 停在初始值） | medium | ✅ 已修（resize 时重绘） |

未发现问题的方面（已测）：390/1200/1440 三档无横向溢出；宽表格用 `.table-wrap` 内部横滚；
表格是真 `<th>`；全程 0 JS 异常；非法文件名有中文提示。

### 16.1 CI 已实跑通过（2026-10-30）

`.github/workflows/verify.yml` 三个 job 在 GitHub 上真跑过，**全部 success**：
Rust（51 测试 + wasm32 交叉编译）、CF Access 鉴权（38 用例 + typecheck）、
前端（typecheck + build + dist 25 MiB 上限守卫）。

第一次真跑是**红的**，原因值得记：`three_real_records_match_l0_fingerprint`
依赖 `~/Downloads/R*`（心电数据不进版本库），CI 里 0/3 条后 `assert!(checked >= 1)` panic。
修法：新增 `dat_dir()`（默认 `$HOME/Downloads`，`ECG_DAT_DIR` 可覆盖，不再硬编码 Windows 路径），
目录不存在则**跳过**；目录存在却一条都读不到才报错（路径写错必须暴露）。
本地仍真校验 3/3 条指纹 + 14 条记录（0.6 s），CI 里 5 个用例 0.00 s 全跳过。

> 教训：**"写了 CI 但没跑过" ≈ 没有 CI**。这次是推上去才发现的。

## 17. 架构瘦身（同一轮做的减法）

原则：**能不写就不写，能不配就不配**。删掉的东西：

| 删掉 | 原因 |
|---|---|
| `ECG_ZSTD_LEVEL` 环境变量覆盖 | 契约就是固定 9；加开关等于把产出规格变成隐式运行时状态。要改就改常量 |
| `decode::peek_meta()` | 只被自己的测试调用，无人使用 |
| `types::r2_key_daily()` | Python 侧自己拼这个键，Rust 这份没人调（键格式在本文 §3 与 `publish_d1.py` 里） |
| `scripts/cloud/seed_duckdb_wasm.py` | 与 `publish_d1.py --wasm` 完全重复 |
| `rust/target/` 的窄 ignore | 改成 `**/target/`：从子 crate 跑 cargo 会生成 `rust/ecg-core/target/`，旧规则漏了它，差点把构建产物提交进去 |

**没做**的减法（有意保留）：`cf/worker/test/smoke.mjs`（39 KB、163 条断言）看着大，
但它是本地唯一能测 Range/R4/D1 事务的地方，砍了就没有回归保护。

## 18. 对抗性审查（2026-10-30）

`scripts/cloud/adversarial_probe.py` 对着本地**真 Worker** 打畸形输入。
它不是覆盖正常路径（那有 `smoke.mjs` 的 163 条断言），而是故意乱来：
路径穿越、畸形 JSON、超大/超长字段、rid 不一致、并发提交、Range 边界、异常方法。

**结论：0 HIGH / 0 MED。**

| 类别 | 结果 |
|---|---|
| key 注入 `/api/obj/../../etc/passwd` | 405 / 400（key 形状校验拦下） |
| 编码穿越 `/f/..%2f..%2fetc%2fpasswd` | 400 `bad_key` |
| 畸形 commit（非 JSON / 空 / 数组 / 缺字段 / content-type 错） | 400 / 415 |
| rid 不一致、daily 混进 commit、超长字段 | 400 |
| rid 形状（`..` / `R` / `R123` / `%00` / 非法月份） | 400 / 404 |
| Range（`0-0`、`-1`、越界、逆序、非法、多段、`-0`） | 206 / 416 / 200（非法 Range 忽略回落） |
| **4 路并发 commit 同一 rid** | 全 200，**files 仍 2 条**（DELETE+INSERT 事务是原子的） |
| 2 MB body | 413 |
| 异常方法（POST/PUT/DELETE/TRACE 到只读端点） | 405 |

唯一的 INFO：`GET /f/../../../../etc/passwd` 返回 200，但**内容是 SPA fallback 的 index.html** ——
该路径在到达 Worker 之前就被 URL 解析器规范化成 `/etc/passwd`，不再带 `/f/` 前缀，
于是落到静态资源层被 `not_found_handling = "single-page-application"` 兜住。
这是 SPA 的正常行为，**不是目录穿越**。

> 这个探针自己制造过 2 个误报，都靠"先验证 body 再下结论"拦住了，回归测试里已写注释：
> ① 把任何 `200` 当危险 → 误报 SPA fallback；② 批量替换 rid 时把「key 不属于该 rid」
> 用例的两边改成同一个 rid，用例失效反而白报 HIGH。**对抗性测试的误报和漏报一样贵。**


## 19. L0 迁移到 ECGL0 完成（2026-10-30/31）

PR#2（ECGL0 格式）合并后，signal 层**全量迁到 ECGL0**，parquet signal 路径删除。

### 19.1 线上结果（独立核验，不采信迁移脚本自检）

| 项 | 结果 |
|---|---|
| R2 signal 对象 | 15/15 条全部 `.ecgl0`，旧 `data.parquet` 已清理 |
| D1 catalog | signal 行全部指向 `.ecgl0` |
| 逐点无损 | 14 条本地记录：parquet 116,349,938 B → ECGL0 **60,282,720 B（1.9301×）**，**0 点差异** |
| 浏览器写入兼容 | `R20261030004301`（`source=web-wasm`，10,800,000 点）由**原生解码器读通** ⇒ 双实现字节兼容（线上实证） |
| 30 s 窗口解码 | 中位 **7.6 ms** / p95 13.5 ms（原 DuckDB+Range 28.6 ms，**3.8×**） |
| 全量解码 | 438 ms（看板不走这条路） |
| wasm 体积 | 1,178 KB → **1,650 KB**（brotli 后 +73 KB，主要是内嵌 455 KB 概率表） |

### 19.2 迁移顺序（保证任何一步失败都不会丢数据）

`编码 → 用 DuckDB 读 parquet.adc 当基准逐点验证 → 上传 .ecgl0 → 改 D1 → 删旧 parquet`。
先传新对象再删旧对象，中途失败最坏是"多一个孤儿对象"，不会出现"catalog 指向不存在的键"。

### 19.3 这一轮抓到的三个真 bug（都只在真跑时暴露）

1. **`publish_d1.py` 会删掉 signal 的 catalog 行**
   它生成 `DELETE FROM files WHERE record_id=?` 再插非 signal 行 ⇒ 每重灌一次 catalog，
   `migrate_l0` 写进去的 ECGL0 行就被抹掉。表现：对象在 R2、D1 无行，
   看板报「signal（ECGL0）对象不在 catalog 里」、波形空白。
   改为 `AND layer <> 'signal'`。**这个 bug 在生产上同样会毁掉迁移。**

2. **`browser_probe.mjs` 打印失败标记但退出码是 0（假绿）**
   它自己打印的「ECGL0 波形没解出样本」「表格 0 行」「只有 2 个 canvas」「4xx/5xx」
   全都不计入退出码 ⇒ `verify_all` 的看板步可以假通过。
   **意味着过去所有"8 步全过"里，看板那一步一直可能是假绿。**
   修完后第一次跑就暴露看板其实是坏的。

3. **`r2 object delete` 以 0 退出但对象仍在 / 非 0 退出但已成功**
   wrangler 的日志 EPERM 会污染退出码。迁移脚本原来只刷一句 `[warn]` 就过去了，
   线上真的留下了 `R20261018132306` 的 5.2 MB 旧 parquet，而报告写"失败 0"。
   现在删完再取一次确认，重试仍失败就计入 failed。

> 共同教训：**验收门禁本身必须被验证**。三个 bug 里有俩是"脚本说通过但其实没验"，
> 只有一个是真的数据错误。这也是为什么这次迁移坚持用独立基准（DuckDB 读 parquet）
> 而不是编码器自带的 `--check`。
