//! # ecg-core
//!
//! ER1 心电记录的完整计算核：解码 → 峰值 → RR → 指标 → parquet。
//!
//! 同一份代码服务三个宿主：
//! * **原生**（`ecg-cli` / `cargo test`）：跑 golden 对账、回刷历史数据。
//! * **wasm32**（浏览器）：拖拽入库时现场算完、现场写 parquet。
//! * **iOS**（`ecg-ffi`，不启用 `parquet` feature）：实时桥接，喂流式样本拿逐拍 RR。
//!
//! 设计约束：
//! * 不依赖 `chrono` / `serde` / `arrow`：时间换算在 `types` 里自己实现，
//!   parquet 用低层 `SerializedFileWriter`，编码参数完全可控。
//! * 纯计算，不碰 IO、不碰 `window`。
//! * 浮点行为必须可复现：**不使用会随平台差异的 SIMD / 并行归约**。

pub mod decode;
#[cfg(feature = "parquet")]
pub mod ingest;
pub mod daily;
pub mod daily_support;
pub mod l0;
pub mod metrics;
pub mod nn;
#[cfg(feature = "parquet")]
pub mod parquet_out;
pub mod rpeak;
pub mod rr;
#[cfg(feature = "parquet")]
mod sha256;
pub mod types;

#[cfg(target_arch = "wasm32")]
pub mod wasm;

pub use nn::{filter_nn, NnWindow};
pub use rpeak::{StreamBeat, StreamDetector};
pub use types::{Beat, Beats, ParquetBundle, Peaks, Record, RecordMeta};

/// 编码/公式版本号。云端的数字必须带版本，否则与本地 Python 产出口径无法区分。
pub const SIGNAL_VERSION: &str = "l0-1";
/// `rus2.0`（TECH-113）：8–20 Hz + Hamilton 8 拍中位 + `p97/p20` 噪声门控 + QRS 模板缺口回捞。
pub const EVENTS_VERSION: &str = "rus2.0";
/// `rus1.1`：`hr_1min` 追加 `hr_p05` / `hr_p95`（逐拍瞬时 HR 的 5%/95% 分位，仅统计口径，
/// 不改变逐拍/检峰结果）。
pub const METRICS_VERSION: &str = "rus1.1";
