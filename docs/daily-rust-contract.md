# daily-rust contract（本 PR 内部接口，先定死再并行写）

日期：2026-11-09
分支：`feat/daily-rust`（基于 `origin/main` e21c94c）

## 目标

浏览器上传 commit 后，对受影响的本地日：

1. 从 catalog 找当天所有相交记录；
2. DuckDB-WASM 读这些记录的 `events` + `hourly`；
3. 把列拍成 typed arrays，调 WASM `computeDailyJson`；
4. Rust 算出完整 109 列，返回 JSON；
5. 前端 POST `/api/daily`，Worker 整行 upsert `daily` + `daily_extra`。

Python 不参与运行时。`nk2/pipeline/build_daily.py` 只做对拍 oracle。

## Rust 模块边界（避免并行冲突）

| 文件 | owner | 内容 |
|---|---|---|
| `rust/ecg-core/src/daily.rs` | rust-daily | 日聚合、JSON 输出；只调用 `metrics::*` / `daily_support::*` 的公开函数 |
| `rust/ecg-core/src/daily_support.rs` | rust-algos | 补齐算法：SampEn、HRF、DR、HRT、心律失常、band_powers_full |
| `rust/ecg-core/src/metrics.rs` | rust-algos | 只在文件末尾追加 `pub fn`，不改已有函数签名/行为 |
| `rust/ecg-core/src/wasm.rs` | rust-daily | 只加 `computeDailyJson` 导出 |
| `rust/ecg-core/src/lib.rs` | rust-daily | 只加 `pub mod daily; pub mod daily_support;` |
| `cf/worker/src/daily.ts`、`cf/worker/test/smoke.mjs` | worker-daily | POST 整行协议 |
| `cf/web/src/daily/*.ts`、`cf/web/src/upload.ts`、`cf/web/src/wasm.ts`、`cf/web/src/api.ts` | web-daily | 浏览器取数 + 调 wasm + POST |

## WASM ABI

```ts
computeDailyJson(
  day: string,                 // "2026-11-09"
  rids: string,                // "R...|R..."，record_idx 的下标就是这里的分段
  tMs: Float64Array,           // 每拍 R 峰绝对 Unix ms，升序
  rrMs: Float64Array,          // 对应 rr_ms
  isNn: Uint8Array,            // 0/1
  quality: Float32Array,       // 0..1
  ectopic: Uint8Array,         // 0=none, 1=PVC_like, 2=PAC_like
  missed: Uint8Array,          // 0/1
  recordIdx: Uint16Array,      // 对应 rids 下标
  hourlyTMs: Float64Array,     // hourly 行时间（Unix ms）
  hourlyRsp: Float32Array,     // 对应 rsp_bpm；null 用 NaN
  hourlyPause2: Int32Array,    // pause_count_gt2s
  hourlyPause3: Int32Array,    // pause_count_gt3s
  hourlyEctopic: Int32Array,   // ectopic_count
  hourlyTachy: Float32Array,   // tachycardia_burden_pct；null 用 NaN
  hr1Ms: Float64Array,         // 全历史 hr_1min 的 ts（Unix ms）
  hr1Hr: Float32Array,         // 全历史 hr_1min 的 mean_hr
) -> string                    // 109 列 JSON（snake_case）
```

约束：

- 所有数组长度必须一致（`hourlyTMs` 与 4 个 hourly 列一致，`hr1Ms`/`hr1Hr` 一致）；
- `rrMs` 允许 NaN（末拍）；
- 输出 JSON 的键 = D1 列名；`day` 由前端补，`computed_at` 由 Worker 补；
- 输出包含 `formula_version = "daily-rus1.0"`、`day_ts = "<day>T00:00:00+08:00"`；
- 浮点不可用一律 `null`，不填 0；计数类按 Python `build_daily.py` 口径（0 就是 0）。

## `daily_support.rs` 公开接口（rust-algos 实现，rust-daily 调用）

```rust
pub struct BandPowersFull {
    pub tp: f64, pub ulf: Option<f64>, pub vlf: f64, pub lf: f64, pub hf: f64,
    pub lf_nu: Option<f64>, pub hf_nu: Option<f64>, pub lf_hf: Option<f64>,
    pub f_slope: Option<f64>,
}
pub fn band_powers_full(nn: &[f64]) -> Option<BandPowersFull>;
pub fn entropy_sample(nn: &[f64]) -> Option<f64>;

#[derive(Default, Clone, Copy)]
pub struct Hrf { pub pip: Option<f64>, pub ials: Option<f64>, pub pss: Option<f64>, pub pas: Option<f64> }
pub fn heart_rate_fragmentation(nn: &[f64]) -> Hrf;

#[derive(Default, Clone, Copy)]
pub struct DecelRuns { pub dr2: Option<i64>, pub dr4: Option<i64>, pub dr8: Option<i64> }
pub fn decel_runs(nn: &[f64]) -> DecelRuns;

#[derive(Default, Clone, Copy)]
pub struct Hrt {
    pub n_vpcs: i64, pub to_pct: Option<f64>, pub ts_ms_per_beat: Option<f64>,
    pub tt: Option<f64>, pub hrt_class: Option<f64>, pub hrt_usable: bool,
}
pub fn hrt_summary(rr: &[f64], is_nn: &[bool]) -> Hrt;

#[derive(Default, Clone, Copy)]
pub struct Arrhythmia {
    pub couplets: i64, pub triplets: i64, pub nsvt: Option<i64>,
    pub bigeminy_runs: i64, pub pvc_burden_pct: Option<f64>, pub pac_burden_pct: Option<f64>,
}
/// ectopic: 0=none, 1=PVC_like, 2=PAC_like
pub fn arrhythmia_patterns(rr: &[f64], ectopic: &[u8]) -> Arrhythmia;
```

## 109 列

以 `scripts/catalog/daily_tables.json` 为准：`daily` 92 + `daily_extra` 17（另 `day` 主键）。

## 口径

- 本地日 = Asia/Shanghai 00:00–24:00；Rust 已有 `TZ_OFFSET_MS`。
- 日级时域/Poincaré/DFA/频域/PRSA 在当天合并 NN 上重算。
- `hrv_5min` / `hr_1min` 按 record 分别用 `metrics::compute` 生成，再按本地日汇总。
- 静息门 `min(100, P25(全历史 1min mean_hr) + 12)`；天数 <3 或样本 <500 用 100。
- `rsp_bpm_median` 取当天 `hourly.rsp_bpm` 的中位数；`rsp_hours` = 非空个数。
- 昼夜：夜 00–06、日 08–20；`span_h >=18` 且 `coverage_min/60 >=18` 才输出；cosinor 需 ≥18 个小时点。
- `pvc_burden_pct` / `pac_burden_pct` / `nsvt` 用 `ectopic` 编码；旧记录 events 里有 `ectopic_class` 字符串，前端映射。
- HRT / 心律失常按 `nk2/pipeline/hrt.py` / `dc_hrt.py` 移植；`hrt_usable = n_vpcs >= 20`。

## 测试

- `cargo test --release` 不挂；
- Rust 对拍：`scripts/dev/daily_oracle.py` 导出真实 1–2 天输入 + Python 109 列，Rust `cargo test --release --test daily_oracle` 逐列比对；
- Worker smoke：109 字段整行接受、缺字段拒绝；
- 前端 `pnpm build`。

## 当前状态（2026-11-10）

- 已实现 `rust/ecg-core/src/daily.rs` + `daily_support.rs`；`computeDailyJson` 导出已
  通过 Node 直接调用验证。
- 对拍：2026-10-27（4 条记录同日）/ 2026-11-08 / 2026-11-09 三天，109 列逐列与 Python 一致（浮点容差 1e-4 相对），
  Rust native 与 WASM 都跑过。
- Worker smoke 178 项全过（含 POST 完整 109 列、缺列/多列/31 天限制）。
- 前端 `pnpm build` 通过；入库 commit 后自动重算受影响日。
- 旧数据迁移：部署后打开 `upload.html?rebuild_daily=1`，浏览器会把 catalog 里所有
  记录覆盖的日重算一遍（一次性；正常入库只算受影响日）。
- 值缺失原则：`ectopic_class` / `rsp_bpm` 这类需要 L1/L2 富化的输入，现有数据没有时
  对应列写 `null`，不填 0 伪造。
