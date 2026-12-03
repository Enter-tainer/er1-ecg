//! ECGL0（v2）：ECG L0 波形的自研无损编码格式 —— **Rust 生产实现**。
//!
//! 契约见 `docs/ecgl0-format.md`（§3 容器布局 / §4 算术编码器 / §5 模型 / §6 API / §7 验收）。
//! 与 SPEC 的偏差与取舍集中记录在 [`README.md`（同目录）](README) 与下面的「与 SPEC 的取舍」。
//! 跨实现（Python 参考解码器 `model-lab`、独立解码器 `verify-eval`）必须照同一份约定。
//!
//! # 快速用法
//!
//! ```no_run
//! use ecg_core::l0::{encode_l0, decode_l0, decode_l0_window, L0Config};
//! # fn f(adc: &[i16], anchors: &[u32]) -> Result<(), ecg_core::l0::L0Error> {
//! let cfg = L0Config::default();
//! let bytes = encode_l0(adc, 1_761_000_000_000, 125, Some(anchors), &cfg)?;
//! assert!(bytes.starts_with(b"ECGL0\0\0\0"));
//! let dec = decode_l0(&bytes)?;                       // 全量
//! let win = decode_l0_window(&bytes, 1000, 3750)?;    // 30 s 窗口（从 sync 点重放）
//! assert_eq!(&dec.adc[1000..4750], &win[..]);
//! # Ok(()) }
//! ```
//!
//! # 格式总览（小端）
//!
//! ```text
//! [HEADER 72B][BLOCK INDEX n_blocks×12B][VALID RLE 可选][BLOCK × n_blocks]
//! ```
//!
//! * **HEADER 72 B**：magic `b"ECGL0\0\0\0"`、version=2、flags(bit0=has_valid_bitmap)、
//!   fs_hz、t0、n_samples、block_samples、n_blocks、**sync_samples**、index_off=72、
//!   index_len、adc_min/adc_max、n_invalid、**phase_bins**、`crc32(buf[0..64])`。
//! * **BLOCK INDEX**：每块 `u32 n_samples_in_block, u32 byte_off, u32 byte_len`；
//!   `byte_off` 相对 data 区起点 = `72 + index_len + valid_rle_len`。
//! * **VALID RLE**：`u32 n_runs` + `n_runs × u32 run_len`，**首 run 恒为 valid=1**，
//!   之后 0/1 交替；"sample 0 无效"用**零长度首 run** 表达。
//! * **BLOCK**：`u8 mode, i32 first_adc, u16 n_anchors, u16 prev_anchor_gap, 锚点阵列`
//!   + 算术编码流（锚点 = u8 差分；见 `block.rs`）。
//!
//! # 关键机制：warm start + sync 点
//!
//! v1.0 每块重置概率表，实测学习成本高达 **0.44 bit/点**（4096 点/块）。v1.1 把"概率重置"
//! 与"索引块"解耦：
//!
//! * 概率表在**文件首**与每个 **sync 点**（`block_start % sync_samples == 0`）重置；
//! * 其余块**继承上一块的概率状态**（warm start）；
//! * `decode_l0_window` 从 `(start / sync_samples) * sync_samples` 重放，丢掉前缀。
//!
//! `sync_samples` 只在**块起点**生效（`block_start % sync == 0` 时重置概率表）：`sync <= block` 等价于"每块重置"，不要求非得是 block 的整数倍。
//! `sync_samples == 0` 表示"只在文件首重置"（全文件一条自适应链）。
//!
//! # 概率表
//!
//! `probs[N_CTX][N_SLOT]`，两个维度都由 `model_id` 决定（见 [`ModelSpec::from_id`]）：
//!
//! | model_id | `N_CTX` | `N_SLOT` | probs 大小 |
//! |---|---|---|---|
//! | 1（历史相位档） | 221 / 3,757 / 7,293 | 25 | ≤188 KB |
//! | **3（发布档）** | **663** | **343** | **455 KB** |
//!
//! 槽位布局（两个档通用）：`0` = zero 标志；`1..=18` = unary 阶数 `t = 0..=17`（**不截断**）；
//! mantissa 槽：`model 1` 是 `19 + k`（顶部 6 位自适应），`model 3` 是 `19 + m*18 + k`
//! （**条件在阶数 `m` 上**，全部自适应）。
//!
//! # 与 SPEC 的取舍
//!
//! | # | 项 | 说明 |
//! |---|---|---|
//! | 1 | **version=1 不解码** | v1 布局（64 B 头 / 7 B 块头 / u16 锚点 / 每块重置 / 12 槽模型）从未部署，磁盘上也没有遗留产物；同时支持两套会让解码器分叉、增加 verify 成本。`decode_l0` 对 version=1 明确返回 `UnsupportedVersion(1)`，不静默解错。 |
//! | 2 | `encode_l0` 无 valid 入参 | 追加 [`encode_l0_with_valid`]；[`encode_l0`] 从 `adc == 32767` 推导。实测 14 条记录上 `valid=false` ⇔ `adc==32767`（mismatch=0）。 |
//! | 3 | `L0Config { block_samples }` | 增加 `sync_samples` / `phase_bins` / `ltp`（均有默认值）；SPEC §6 的字段名与语义不变。 |
//! | 4 | 编码路径禁止浮点 | 全部 u32/u64/i32 整数运算；相位用整数乘移位（无浮点、无 round）。 |
//!
//! # 性能与内存
//!
//! * 编码：默认**单遍**（mode0，不做 mode1 试算）；`ltp=true` 时逐块试算两模式。
//! * 解码：全量顺序解；窗口从 sync 点重放（≤ `sync_samples` 个样本）。
//! * 概率表（**堆上 `Vec<u16>`，整条记录复用一份**）：发布档 663×343×2 B = **455 KB**；
//!   历史档最大 7,293×25×2 ≈ 356 KB。
//! * ⚠️ 概率表变大不是免费的：455 KB 会把 L2 挤掉，`decode_l0_window` 重放长前缀时明显变慢。
//!   这也是"发布档 `sync` 用 512K 而非 2M"的原因（见 `default_sync_for`）。

mod block;
mod ctx;
mod model;
mod range;

#[cfg(all(feature = "parquet", not(target_arch = "wasm32")))]
mod parquet_in;

use std::fmt;

pub use block::{anchors_len, BLOCK_HEAD, MODE_DELTA, MODE_LTP, NO_PREV_GAP};
pub use model::{PRIOR_MAX, PRIOR_MIN};
use std::cell::RefCell;
use std::sync::OnceLock;

pub use ctx::{
    n_ctx, phase_levels, CtxKind, ModelSpec, MAX_PHASE_BINS, Q1_LEVELS, Q2_LEVELS,
};
pub use model::{MOVE_BITS, N_SLOT, PROB_BITS};

/// 真数据入口（parquet → adc/valid/ts）。仅原生目标且启用 `parquet` feature。
///
/// `ecg-ffi`（iOS）刻意用 `default-features = false` 编 `ecg-core`（否则会拉 zstd 的
/// C 代码，破坏交叉编译），此时本模块不存在；只按 `not(wasm32)` 门控会让 iOS 编译失败。
#[cfg(all(feature = "parquet", not(target_arch = "wasm32")))]
pub use parquet_in::{read_parquet_adc, read_parquet_peak_index, ParquetSignal};

/// 魔数：`"ECGL0"` + 3 个 NUL = 8 字节。
pub const MAGIC: [u8; 8] = *b"ECGL0\0\0\0";
/// 当前容器版本。
pub const VERSION: u16 = 2;
/// `model_id = 3` 的全局静态先验表（**表是格式的一部分**：换表必须 bump `model_id`）。
///
/// 形状：`663 ctx × 343 slot` 的 `u16` LE，值域 `[31, 2017]`，语义 = **P(bit == 0) × 2048**
/// （与编码器 `probs` 槽同极性，可直接赋值；`P(bit == 1) = 2048 - value`）。
///
/// 文件：`src/l0/model3_table.bin`（454,818 B）
/// sha256：`22a134ffa7751540665840ea1b003b7c7cae09077411f8dec9cb03334a02ede6`
///
/// 来源：离线在 14 条记录上（留一法评估）按 `alpha=0.5` 平滑统计 + NN 结构正则化导出，
/// 与 `research/l0-lab 分支的 nn/out/table_meta.json` 的 `probs0_u16le.bin` 逐字节相同。
pub fn model3_table() -> &'static [u16] {
    static TABLE: OnceLock<Vec<u16>> = OnceLock::new();
    TABLE.get_or_init(|| {
        let raw: &[u8] = include_bytes!("model3_table.bin");
        debug_assert_eq!(raw.len() % 2, 0, "model3_table.bin 必须是 u16 LE 数组");
        raw.chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect()
    })
}

thread_local! {
    /// `decode_l0_window` 复用的概率表缓存。
    ///
    /// `model_id = 3` 的 probs 是 663×343×2 ≈ **455 KB**；随机访问每秒可能调用多次，
    /// 每次 `Probs::new` 会反复分配/清零。这里按线程缓存一份，形状匹配就复用。
    static WINDOW_PROBS: RefCell<Option<model::Probs>> = const { RefCell::new(None) };
}

/// **发布档**模型编号（头部 off 61，1 字节）。
///
/// `3` = 偏移 39 桶 × q1（663 ctx）+ mantissa **按阶数 `m` 条件化**（`N_SLOT=343`）
/// + 随代码内嵌的全局先验表。
///
/// 完整模型表见 [`ModelSpec::from_id`]，**只认两个编号**：
///
/// | id | ctx | N_CTX | N_SLOT | 说明 |
/// |---|---|---|---|---|
/// | 1 | 相对相位 × q1 × q2 | 221/3757/7293 | 25 | 历史档（**只解不产**） |
/// | **3** | **偏移39 × q1** | **663** | **343** | **发布档（默认产出）** |
///
/// 开发期短暂存在过的 `model_id=2`（偏移 ctx + 37 槽、无全局表）**从未发布，已删除**；
/// 其它任何值解码端一律 `UnsupportedModel`（**绝不"尽力解"**）。
/// 常量变更 → 新增编号，容器 `version` 不变。
pub const L0_MODEL_ID: u8 = 3;
/// `n_samples` 的绝对上限（防"大文件 + 荒唐样本数"一起构成的分配炸弹）。
///
/// 现实上限：24 h @125 Hz = 10,758,750 点；即使 48 h 也只有 ~2.2e7。
/// 取 2^31（≈21 亿点 ≈ 4.7 年）纯属"绝不可能合法"的硬闸，不约束任何真实数据。
pub const MAX_N_SAMPLES: u32 = 1 << 31;

/// 头部字节数。
pub const HEADER_LEN: usize = 72;
/// 索引项字节数。
pub const INDEX_ENTRY_LEN: usize = 12;
/// 默认块大小（索引粒度；SPEC v1.1）。
pub const DEFAULT_BLOCK_SAMPLES: u32 = 65_536;
/// 默认概率硬重置间隔（2,097,152 点 ≈ 4.7 h @125 Hz）。
///
/// 实测（24h 记录，冻结常量）：262144→0.7755 / 524288→0.7735 / 1048576→0.7532 /
/// **2097152→0.7472**（唯一让 24h ≤0.75 的一档）/ 无重置→0.7544（窗口退化为全文件，不可用）。
///
/// 代价是随机访问：窗口解码最坏 ~82 ms（平均 ~35 ms），与 parquet+DuckDB 路径同量级，
/// 交互式看板无感 —— 全项目随机访问预算因此从 60 ms 上调到 **100 ms**。
///
/// **低延迟档**：更在意窗口延迟时用 `sync_samples = 1_048_576`（窗口 max ~42 ms，
/// 代价体积 +0.8%）。两档都只是头字段，解码端照读，不涉及格式/常量指纹。
pub const DEFAULT_SYNC_SAMPLES: u32 = 2_097_152;
/// 默认相位桶数（SPEC v1.1 推荐 16）。
pub const DEFAULT_PHASE_BINS: u32 = 16;
/// 块大小上限（`u32` 索引与内存安全）。
pub const MAX_BLOCK_SAMPLES: u32 = 1 << 22;

/// 设备填充/无效点的 ADC 值。
const PAD_ADC: i16 = 32767;

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/// ECGL0 的全部错误。**解码路径不 panic、不越界**（SPEC §7.7）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum L0Error {
    /// 魔数不符（不是 ECGL0 文件）。
    BadMagic,
    /// 版本不支持（v1 未部署且布局不同，明确拒绝）。
    UnsupportedVersion(u16),
    /// 数据被截断（长度不足 / 码流提前用尽）。
    Truncated,
    /// 索引自相矛盾（越界、和不为 n_samples 等）。
    BadIndex,
    /// 时间戳网格不规则（SPEC §3：不静默降级）。
    IrregularTimestamps,
    /// 头部 CRC32 不符。
    CrcMismatch,
    /// 头部字段非法（phase_bins 越界、sync 不是块大小整数倍等）。
    BadHeader(&'static str),
    /// `model_id` 不是本实现支持的模型常量集（**绝不"尽力解"**）。
    UnsupportedModel(u32),
    /// 其它损坏（带静态说明，便于定位）。
    Corrupt(&'static str),
}

impl fmt::Display for L0Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            L0Error::BadMagic => write!(f, "不是 ECGL0 文件（magic 不符）"),
            L0Error::UnsupportedVersion(v) => write!(
                f,
                "不支持的 ECGL0 版本 {v}（本实现只解 version={VERSION}）"
            ),
            L0Error::Truncated => write!(f, "数据被截断"),
            L0Error::BadIndex => write!(f, "块索引非法"),
            L0Error::IrregularTimestamps => write!(f, "时间戳网格不规则（期望 t0 + i*1000/fs）"),
            L0Error::CrcMismatch => write!(f, "头部 CRC32 不符"),
            L0Error::BadHeader(why) => write!(f, "头部字段非法: {why}"),
            L0Error::UnsupportedModel(id) => write!(
                f,
                "不支持的 model_id={id}（本实现只认 1=历史相位档 与 {} = 发布档）",
                L0_MODEL_ID
            ),
            L0Error::Corrupt(why) => write!(f, "码流损坏: {why}"),
        }
    }
}

impl std::error::Error for L0Error {}

// ---------------------------------------------------------------------------
// 配置 / 头 / 结果
// ---------------------------------------------------------------------------

/// `model_id` → 推荐的 `sync_samples`（按"模型变大后 L2 被挤"的实测结果分档）。
///
/// * `model 2`（probs 663×37×2 = 49 KB）：2,097,152 —— 长前缀重放仍能留在 L2 里，窗口 max ≈ 88 ms。
/// * `model 3`（probs 663×343×2 = 455 KB）：524,288 —— 455 KB 概率表会把 L2 挤爆，
///   2M 档窗口 max 反而劣化到 ~126 ms（超 100 ms 预算）；降到 512K 只 +0.044% 体积，
///   窗口 max 却降到 ~23 ms。
///
/// **这是"模型变大"的隐性代价**：表的体积不是免费的，它和随机访问延迟直接冲突。
pub const fn default_sync_for(model_id: u8) -> u32 {
    match model_id {
        3 => 524_288,
        _ => DEFAULT_SYNC_SAMPLES,
    }
}

/// 编码配置。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct L0Config {
    /// 索引块大小（默认 65536）。**不再是概率重置粒度**（见 `sync_samples`）。
    pub block_samples: u32,
    /// 概率硬重置间隔（默认 2_097_152；0 = 只在文件首）。必须是 `block_samples` 的整数倍。
    pub sync_samples: u32,
    /// **legacy `phase_bins`**：只对 `model_id = 1` 有意义（必须是 0 / 16 / 32）。
    ///
    /// `model_id >= 2` 时该字段**无语义**：编码端在头部 off 60 写 `0`（与参考实现一致），
    /// 解码端忽略它。别用它去推 `N_CTX` —— 桶数由 `model_id` 决定（见 [`ModelSpec::from_id`]）。
    pub phase_bins: u32,
    /// 模型编号（`model_id`）：见 [`ModelSpec::from_id`] 的表。默认 [`L0_MODEL_ID`] = 3（发布档）。
    pub model: u8,
    /// 是否逐块试算 LTP（mode 1）。默认 `false`：实测净收益仅 0.008 B/点，却要 2× 编码时间。
    pub ltp: bool,
}

impl Default for L0Config {
    fn default() -> Self {
        Self {
            block_samples: DEFAULT_BLOCK_SAMPLES,
            // **必须与 `auto_for` 一致**：`sync` 是按 `model_id` 分档的默认值
            // （model 3 → 524,288）。曾经这里硬写 `DEFAULT_SYNC_SAMPLES`(2M)，
            // 而 `wasm.rs::encodeL0` 用的正是 `default()` ⇒ 浏览器编码与 CLI 产出
            // 不同字节、窗口耗时从 ~9 ms 劣化到 ~40 ms。
            sync_samples: default_sync_for(L0_MODEL_ID),
            phase_bins: DEFAULT_PHASE_BINS,
            model: L0_MODEL_ID,
            ltp: false,
        }
    }
}

impl L0Config {
    pub fn new() -> Self {
        Self::default()
    }

    /// 按记录长度自动选模型（**推荐入口**，CLI 默认用它）。
    ///
    /// * `n_samples < 1_000_000` → `phase_bins = 0`（短记录上下文学不起来；实测 191,250 点
    ///   记录：bins0 **0.7216** / bins16 0.7574 / bins32 0.7761）。
    /// * 其它 → 默认 `phase_bins = 16`（24h 实测最优；32 反而更差）。
    ///
    /// `sync_samples` / `block_samples` / `model` 用默认值。
    pub fn auto_for(n_samples: u32) -> Self {
        let mut c = Self::default();
        if n_samples < 1_000_000 {
            c.phase_bins = 0;
        }
        c.sync_samples = default_sync_for(c.model);
        c
    }

    /// 本配置对应的模型规格（未知组合 → `None`）。
    pub fn model_spec(&self) -> Option<ModelSpec> {
        ModelSpec::from_id(self.model, self.phase_bins)
    }

    pub fn with_model(model: u8) -> Self {
        Self {
            sync_samples: default_sync_for(model),
            model,
            ..Self::default()
        }
    }

    pub fn with_block_samples(block_samples: u32) -> Self {
        Self {
            block_samples,
            ..Self::default()
        }
    }

    pub fn with_phase_bins(phase_bins: u32) -> Self {
        Self {
            phase_bins,
            ..Self::default()
        }
    }

    pub fn with_sync(sync_samples: u32) -> Self {
        Self {
            sync_samples,
            ..Self::default()
        }
    }
}

/// 解析后的容器头（诊断/验收用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct L0Header {
    pub version: u16,
    pub flags: u16,
    pub fs_hz: u32,
    pub t0_unix_ms: i64,
    pub n_samples: u32,
    pub block_samples: u32,
    pub n_blocks: u32,
    /// 概率硬重置间隔（0 = 只在文件首）。
    pub sync_samples: u32,
    pub index_off: u32,
    pub index_len: u32,
    pub adc_min: i32,
    pub adc_max: i32,
    pub n_invalid: u32,
    /// 相位桶数（0 / 16 / 32）。
    pub phase_bins: u32,
    /// 模型常量集编号（见 [`L0_MODEL_ID`]）。
    pub model_id: u8,
    pub has_valid_bitmap: bool,
}

impl L0Header {
    /// 索引结束后的字节偏移（= VALID RLE 起点）。
    pub fn after_index(&self) -> usize {
        self.index_off as usize + self.index_len as usize
    }

    /// 平均每点字节数（验收 §7.2）。
    pub fn bytes_per_sample(&self, total_bytes: usize) -> f64 {
        if self.n_samples == 0 {
            0.0
        } else {
            total_bytes as f64 / self.n_samples as f64
        }
    }

    /// 上下文总数（按 `model_id` + bins 推出的模型规格）。
    pub fn n_ctx(&self) -> usize {
        match ModelSpec::from_id(self.model_id, self.phase_bins) {
            Some(s) => s.n_ctx(),
            None => 0,
        }
    }

    /// 模型规格（未知 → `None`）。
    pub fn spec(&self) -> Option<ModelSpec> {
        ModelSpec::from_id(self.model_id, self.phase_bins)
    }
}

/// 全量解码结果。
#[derive(Debug)]
pub struct DecodedL0 {
    pub adc: Vec<i16>,
    pub t0_unix_ms: i64,
    pub fs_hz: u32,
    /// `Some(v)`：`v[i] == 1` 表示有效；`None` 表示无位图（全部有效）。
    pub valid: Option<Vec<u8>>,
}

/// 编码统计（`l0-bench` 打印；不参与码流）。
#[derive(Clone, Copy, Debug, Default)]
pub struct EncodeStats {
    pub n_blocks: u32,
    pub blocks_mode0: u32,
    pub blocks_mode1: u32,
    pub trial_bytes_mode0: u64,
    pub trial_bytes_mode1: u64,
    pub block_bytes: u64,
    pub saved_by_mode1: u64,
    pub n_anchors: u64,
    pub anchor_bytes: u64,
}

// ---------------------------------------------------------------------------
// CRC32（IEEE 802.3，反射多项式 0xEDB88320）= zlib.crc32
// ---------------------------------------------------------------------------

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}

static CRC_TABLE: [u32; 256] = crc_table();

/// CRC32（与 zlib / `crc32fast` 同参数；SPEC §3 的 `zlib.crc32`）。
pub fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c = CRC_TABLE[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    c ^ 0xFFFF_FFFF
}

// ---------------------------------------------------------------------------
// 小端读写（全带边界检查）
// ---------------------------------------------------------------------------

#[inline]
fn get(buf: &[u8], off: usize, n: usize) -> Result<&[u8], L0Error> {
    let end = off.checked_add(n).ok_or(L0Error::Truncated)?;
    buf.get(off..end).ok_or(L0Error::Truncated)
}

#[inline]
fn rd_u16(buf: &[u8], off: usize) -> Result<u16, L0Error> {
    let s = get(buf, off, 2)?;
    Ok(u16::from_le_bytes([s[0], s[1]]))
}

#[inline]
fn rd_u32(buf: &[u8], off: usize) -> Result<u32, L0Error> {
    let s = get(buf, off, 4)?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[inline]
fn rd_i32(buf: &[u8], off: usize) -> Result<i32, L0Error> {
    Ok(rd_u32(buf, off)? as i32)
}

#[inline]
fn rd_i64(buf: &[u8], off: usize) -> Result<i64, L0Error> {
    let s = get(buf, off, 8)?;
    Ok(i64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

// ---------------------------------------------------------------------------
// 头部
// ---------------------------------------------------------------------------

/// 解析并校验容器头（SPEC §3）。
pub fn decode_l0_header(buf: &[u8]) -> Result<L0Header, L0Error> {
    if buf.len() < HEADER_LEN {
        return Err(L0Error::Truncated);
    }
    if buf[0..8] != MAGIC {
        return Err(L0Error::BadMagic);
    }
    let version = rd_u16(buf, 8)?;
    if version != VERSION {
        return Err(L0Error::UnsupportedVersion(version));
    }
    let flags = rd_u16(buf, 10)?;
    if flags & !1 != 0 {
        return Err(L0Error::BadHeader("flags 有未定义位"));
    }
    let fs_hz = rd_u32(buf, 12)?;
    let t0_unix_ms = rd_i64(buf, 16)?;
    let n_samples = rd_u32(buf, 24)?;
    let block_samples = rd_u32(buf, 28)?;
    let n_blocks = rd_u32(buf, 32)?;
    let sync_samples = rd_u32(buf, 36)?;
    let index_off = rd_u32(buf, 40)?;
    let index_len = rd_u32(buf, 44)?;
    let adc_min = rd_i32(buf, 48)?;
    let adc_max = rd_i32(buf, 52)?;
    let n_invalid = rd_u32(buf, 56)?;
    let phase_bins = buf[60] as u32;
    let model_id = buf[61];
    let reserved1 = rd_u16(buf, 62)? as u32;
    let crc_stored = rd_u32(buf, 64)?;
    let reserved2 = rd_u32(buf, 68)?;

    if crc32(&buf[0..64]) != crc_stored {
        return Err(L0Error::CrcMismatch);
    }
    // 模型：`model_id` 必须认识；头部 bins 字节必须与该模型的 bins 一致
    // （否则解出来的 ctx 全错位 —— 这类错误必须在头部就拦住）。
    ModelSpec::from_id(model_id, phase_bins)
        .ok_or(L0Error::UnsupportedModel(model_id as u32))?;
    // `bins` 只对 model_id=1（相位档）有意义：SPEC 规定它必须是 0 / 16 / 32 之一。
    // `model>=2` 时该字节无语义（编码端写 0），**忽略即可、不得据此报错**。
    if model_id == 1 && !matches!(phase_bins, 0 | 16 | 32) {
        return Err(L0Error::BadHeader("model_id=1 的 bins 只允许 0/16/32"));
    }
    if reserved1 != 0 || reserved2 != 0 {
        return Err(L0Error::BadHeader("reserved 非 0"));
    }
    if fs_hz == 0 || 1000 % fs_hz != 0 {
        return Err(L0Error::BadHeader("fs_hz 必须整除 1000"));
    }
    if block_samples == 0 || block_samples > MAX_BLOCK_SAMPLES {
        return Err(L0Error::BadHeader("block_samples 越界"));
    }
    if sync_samples != 0 {
        // `sync` 只在**块起点**生效（`block_start % sync == 0` 时重置概率表），
        // 所以不要求是 block 的整数倍：`sync <= block` ⇒ 每个块都重置。
        if sync_samples > 1 << 30 {
            return Err(L0Error::BadHeader("sync_samples 过大"));
        }
    }
    if index_off != HEADER_LEN as u32 {
        return Err(L0Error::BadIndex);
    }
    let want_len = n_blocks
        .checked_mul(INDEX_ENTRY_LEN as u32)
        .ok_or(L0Error::BadIndex)?;
    if index_len != want_len {
        return Err(L0Error::BadIndex);
    }
    let want_blocks = if n_samples == 0 {
        0
    } else {
        (n_samples - 1) / block_samples + 1
    };
    if n_blocks != want_blocks {
        return Err(L0Error::BadIndex);
    }
    if n_invalid > n_samples {
        return Err(L0Error::BadIndex);
    }
    let has_valid_bitmap = flags & 1 != 0;
    if (n_invalid == 0) != !has_valid_bitmap {
        return Err(L0Error::BadIndex);
    }
    if adc_min > adc_max {
        return Err(L0Error::BadHeader("adc_min > adc_max"));
    }
    // ---- DoS 防护：不可信头部的 `n_samples` 必须先和文件大小对账，再决定分配 ----
    //
    // 单靠"自洽"校验挡不住畸形文件：一个 ~800 KB 的文件可以声称 n_samples≈5.7e9
    // （u32 内）、索引项都指向合法区间，于是 `vec![0i16; n_samples]` 直接要 11 GB。
    // 实测最好成绩约 0.66 B/点（≈1.5 样本/字节），这里给 **16 样本/字节**
    // （≈10× 余量）的上界：合法文件永远满足，畸形文件当场拒绝。
    //
    // 斜率原来取 128，导致一个 4.8 MB 的文件可以合法声明 n_samples≈6.2e8，
    // 随后 `vec![0u8; n_samples]`（valid 位图）+ 填位图把峰值内存推到 600 MB 量级
    // （**位图那条路径才是吃内存的**，不是 adc：`vec![0i16; n]` 是惰性零页）。
    // 另外加一条**绝对上限**，即使文件本身很大也不允许声明荒唐的样本数。
    if (n_samples as u64) > (buf.len() as u64).saturating_mul(16) + 4096 {
        return Err(L0Error::BadHeader("n_samples 与文件大小不符"));
    }
    if n_samples > MAX_N_SAMPLES {
        return Err(L0Error::BadHeader("n_samples 超出绝对上限"));
    }
    Ok(L0Header {
        version,
        flags,
        fs_hz,
        t0_unix_ms,
        n_samples,
        block_samples,
        n_blocks,
        sync_samples,
        index_off,
        index_len,
        adc_min,
        adc_max,
        n_invalid,
        phase_bins,
        model_id,
        has_valid_bitmap,
    })
}

/// 单条索引项。
#[derive(Clone, Copy, Debug)]
struct IndexEntry {
    n: u32,
    off: u32,
    len: u32,
}

fn parse_index(buf: &[u8], h: &L0Header, data_off: usize) -> Result<Vec<IndexEntry>, L0Error> {
    let mut out = Vec::with_capacity(h.n_blocks as usize);
    let base = h.index_off as usize;
    let mut sum: u64 = 0;
    for j in 0..h.n_blocks as usize {
        let p = base
            .checked_add(j.checked_mul(INDEX_ENTRY_LEN).ok_or(L0Error::BadIndex)?)
            .ok_or(L0Error::BadIndex)?;
        let n = rd_u32(buf, p)?;
        let off = rd_u32(buf, p + 4)?;
        let len = rd_u32(buf, p + 8)?;
        if n == 0 || len < BLOCK_HEAD as u32 {
            return Err(L0Error::BadIndex);
        }
        // **派生校验（SECURITY）**：块内样本数不是自由字段，必须与
        // `n_samples` / `block_samples` 自洽。只校验"总和相等"不够 ——
        // 把倒数第二块 n-1、最后一块 n+1（和不变）就能让下游 `adc[start..end]`
        // 切片越界 panic。畸形头部必须 Err，不能 panic（SPEC §7.7）。
        let expected_n = if j + 1 == h.n_blocks as usize {
            (h.n_samples as u64)
                .checked_sub((j as u64).checked_mul(h.block_samples as u64)
                    .ok_or(L0Error::BadIndex)?)
                .ok_or(L0Error::BadIndex)?
        } else {
            h.block_samples as u64
        };
        if expected_n == 0 || n as u64 != expected_n {
            return Err(L0Error::BadIndex);
        }
        let end = (data_off as u64)
            .checked_add(off as u64)
            .and_then(|x| x.checked_add(len as u64))
            .ok_or(L0Error::BadIndex)?;
        if end > buf.len() as u64 {
            return Err(L0Error::Truncated);
        }
        sum += n as u64;
        out.push(IndexEntry { n, off, len });
    }
    if sum != h.n_samples as u64 {
        return Err(L0Error::BadIndex);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// VALID RLE
// ---------------------------------------------------------------------------

/// 位图：`u32 n_runs` + `n_runs × u32 run_len`，首 run 恒 valid(1)，之后交替；
/// `sample 0` 无效时写零长度首 run。
fn encode_valid_bitmap(valid: &[u8]) -> Vec<u8> {
    debug_assert!(!valid.is_empty());
    let mut runs: Vec<u32> = Vec::new();
    // 首 run 恒为 valid(1)。`sample 0` 无效时，第一次比较必然失配，于是**自然产生**
    // 一个长度 0 的首 run —— 这正是 SPEC §3 约定的表达方式，不需要额外补一个。
    let mut want = true;
    let mut len: u32 = 0;
    for &v in valid {
        let b = v != 0;
        if b == want {
            len += 1;
        } else {
            runs.push(len);
            len = 1;
            want = b;
        }
    }
    runs.push(len);
    debug_assert!(runs.iter().any(|&r| r > 0));
    debug_assert_eq!(runs.iter().sum::<u32>() as usize, valid.len());

    let mut out = Vec::with_capacity(4 + 4 * runs.len());
    out.extend_from_slice(&(runs.len() as u32).to_le_bytes());
    for r in runs {
        out.extend_from_slice(&r.to_le_bytes());
    }
    out
}

fn decode_valid_bitmap(buf: &[u8], off: usize, h: &L0Header) -> Result<(Vec<u8>, usize), L0Error> {
    let n_runs = rd_u32(buf, off)? as usize;
    let bytes = 4usize
        .checked_add(n_runs.checked_mul(4).ok_or(L0Error::BadIndex)?)
        .ok_or(L0Error::BadIndex)?;
    let body = get(buf, off, bytes)?;
    let mut valid = vec![0u8; h.n_samples as usize];
    let mut pos = 0usize;
    let mut want = true;
    for j in 0..n_runs {
        let run = u32::from_le_bytes([
            body[4 + 4 * j],
            body[5 + 4 * j],
            body[6 + 4 * j],
            body[7 + 4 * j],
        ]) as usize;
        let end = pos.checked_add(run).ok_or(L0Error::BadIndex)?;
        if end > valid.len() {
            return Err(L0Error::BadIndex);
        }
        if want {
            for slot in &mut valid[pos..end] {
                *slot = 1;
            }
        }
        pos = end;
        want = !want;
    }
    if pos != valid.len() {
        return Err(L0Error::BadIndex);
    }
    if valid.iter().filter(|&&v| v == 0).count() != h.n_invalid as usize {
        return Err(L0Error::Corrupt("n_invalid 与位图不一致"));
    }
    Ok((valid, bytes))
}

// ---------------------------------------------------------------------------
// 编码
// ---------------------------------------------------------------------------

/// 由 `adc` 推导 valid 位图：`adc == 32767`（[`PAD_ADC`]）视为无效。
///
/// 14 条真实记录上这与 parquet 的 `valid` 列**完全等价**（`valid=false ⟺ adc==32767`），
/// 但**格式语义上二者独立**：`valid` 是旁信息，不是从 `adc` 反推的。所以本函数只是便捷
/// 入口（`.dat` 输入没有 valid 列时用）；[`encode_l0_with_valid`] 传 `None` **不会**自动推导。
///
/// 返回 `None` 表示"没有任何无效样本 ⇒ 不需要位图"。
pub fn derive_valid(adc: &[i16]) -> Option<Vec<u8>> {
    if !adc.iter().any(|&a| a == PAD_ADC) {
        return None;
    }
    Some(
        adc.iter()
            .map(|&a| if a == PAD_ADC { 0 } else { 1 })
            .collect(),
    )
}

/// 编码一条 L0 波形。
///
/// * `adc`：原始 ADC（i16，含 padding 点）。
/// * `t0_unix_ms`：网格首点时刻（UTC ms）。
/// * `fs_hz`：采样率，须整除 1000（125 → 8 ms/点）。
/// * `anchors`：R 峰下标（升序，全局下标）；`None` 则无锚点旁信息。
/// * `cfg`：块大小 / sync 间隔 / 模型编号。
///
/// 便捷入口：`valid` 由 `adc == 32767` 推导（见 [`derive_valid`]）。
/// 上游能区分 valid 与 padding 时用 [`encode_l0_with_valid`]。
pub fn encode_l0(
    adc: &[i16],
    t0_unix_ms: i64,
    fs_hz: u32,
    anchors: Option<&[u32]>,
    cfg: &L0Config,
) -> Result<Vec<u8>, L0Error> {
    // 便捷入口：`.dat` / 裸 adc 没有 valid 列 ⇒ 按 `adc == 32767` 推导位图
    // （14 条真实记录上与 parquet 的 valid 列完全等价；见 `derive_valid`）。
    let derived = derive_valid(adc);
    encode_l0_with_valid(adc, derived.as_deref(), t0_unix_ms, fs_hz, anchors, cfg)
        .map(|(b, _)| b)
}

/// **生产唯一入口**：把一条记录的 ADC 编成 ECGL0（signal 层的唯一格式）。
///
/// 配置**只走** [`L0Config::auto_for`]，这是浏览器与 CLI 产出相同字节的前提：
/// 两边都调这个函数，谁也别自己拼 `L0Config`。
///
/// 血泪史：`wasm.rs::encodeL0` 曾用 `L0Config::default()`（`phase_bins = 16`），
/// 而 CLI 用 `auto_for()`（< 100 万点时 `phase_bins = 0`）——短记录上两者
/// 产出**不同字节**，同一份数据在浏览器入库与回刷之间不可比较。
///
/// `t0_unix_ms` 取网格首点时刻；`anchors` 是 R 峰样本下标（升序、全局下标，
/// 直接来自 `beats.beats[].peak_index`，**不要**做时间→下标换算）。
pub fn encode_record_signal(
    adc: &[i16],
    t0_unix_ms: i64,
    fs_hz: u32,
    anchors: Option<&[u32]>,
) -> Result<Vec<u8>, L0Error> {
    let cfg = L0Config::auto_for(adc.len() as u32);
    encode_l0(adc, t0_unix_ms, fs_hz, anchors, &cfg)
}

/// 同 [`encode_l0`]，可显式给 `valid`（`1` = 有效；`None` = 全部有效）。返回 `(码流, 统计)`。
pub fn encode_l0_with_valid(
    adc: &[i16],
    valid: Option<&[u8]>,
    t0_unix_ms: i64,
    fs_hz: u32,
    anchors: Option<&[u32]>,
    cfg: &L0Config,
) -> Result<(Vec<u8>, EncodeStats), L0Error> {
    encode_l0_ex(adc, valid, t0_unix_ms, fs_hz, anchors, cfg, None, None)
}

/// 同 [`encode_l0_with_valid`]，另外支持**先验概率表**：
///
/// * `prior`：概率表初值（长度必须是 `spec.n_ctx() * spec.n_slot`；`None` = 均匀初值）。
///   每个 sync 点重置时也用它（替代 `PROB_INIT`）—— 先验实验用，不进码流。
/// * `prior_out`：编码结束时的概率表快照（`n_ctx * n_slot` 个 `u16`，行优先）。
///   **注意**：用 `prior` 编出来的码流必须用同一份 `prior` 才能解，属于离线实验开关，
///   不在线上格式语义里（`model_id` 不含它）。
pub fn encode_l0_ex(
    adc: &[i16],
    valid: Option<&[u8]>,
    t0_unix_ms: i64,
    fs_hz: u32,
    anchors: Option<&[u32]>,
    cfg: &L0Config,
    prior: Option<&[u16]>,
    prior_out: Option<&mut Vec<u16>>,
) -> Result<(Vec<u8>, EncodeStats), L0Error> {
    // ---- 参数校验 ----
    if adc.len() > u32::MAX as usize {
        return Err(L0Error::Corrupt("样本数超出 u32"));
    }
    if fs_hz == 0 || 1000 % fs_hz != 0 {
        return Err(L0Error::BadHeader("fs_hz 必须整除 1000"));
    }
    let bs = cfg.block_samples;
    if bs == 0 || bs > MAX_BLOCK_SAMPLES {
        return Err(L0Error::BadHeader("block_samples 越界"));
    }
    if cfg.model == 1 && cfg.phase_bins > MAX_PHASE_BINS {
        return Err(L0Error::BadHeader("phase_bins 越界"));
    }
    let spec = cfg
        .model_spec()
        .ok_or(L0Error::UnsupportedModel(cfg.model as u32))?;
    if spec.bins > u8::MAX as u32 {
        return Err(L0Error::BadHeader("bins 超出 u8 头部字段"));
    }
    // `sync_samples` 只在**块起点**生效（`block_start % sync == 0` 时重置概率表），
    // 所以不要求是 block 的整数倍：`sync <= block` ⇒ 每个块都重置。
    // （参考实现同款语义：`golden_vectors_m3.json` 的 `multi_sync` 是 sync=32768 / block=65536。）
    if cfg.sync_samples > 1 << 30 {
        return Err(L0Error::BadHeader("sync_samples 过大"));
    }
    let bs = bs as usize;
    let n = adc.len();
    let anchors_all: &[u32] = anchors.unwrap_or(&[]);
    for w in anchors_all.windows(2) {
        if w[0] > w[1] {
            return Err(L0Error::Corrupt("anchors 非升序"));
        }
    }
    if valid.is_some_and(|v| v.len() != n) {
        return Err(L0Error::Corrupt("valid 长度不符"));
    }

    // ---- valid 位图 ----
    // ---- valid 位图 ----
    // 语义（与 `research/l0-lab` 分支的 `model_lab` 参考实现逐字节一致的前提）：
    //   * `Some(v)` → 按 v 写位图（全 1 时自然不写）；
    //   * `None`    → **全部有效、不写位图**，不做"adc==32767 ⇒ 无效"的推导。
    // 需要推导的调用方用 [`encode_l0`] 或 [`derive_valid`]。
    let n_invalid = match valid {
        Some(v) => v.iter().filter(|&&x| x == 0).count() as u32,
        None => 0,
    };
    let bitmap = match valid {
        Some(v) if n_invalid > 0 => Some(encode_valid_bitmap(v)),
        _ => None,
    };

    // ---- adc 自检范围 ----
    let (mut adc_min, mut adc_max) = (0i32, 0i32);
    if let Some(&f) = adc.first() {
        adc_min = f as i32;
        adc_max = f as i32;
        for &v in adc {
            let v = v as i32;
            if v < adc_min {
                adc_min = v;
            }
            if v > adc_max {
                adc_max = v;
            }
        }
    }

    // ---- 逐块编码（warm start + sync 重置）----
    let n_blocks = if n == 0 { 0 } else { (n - 1) / bs + 1 };
    // 模型规格（ctx 方案 + 槽数）
    let mut stats = EncodeStats::default();
    let mut data: Vec<u8> = Vec::with_capacity(n / 2 + 4096);
    let mut index: Vec<IndexEntry> = Vec::with_capacity(n_blocks);
    let mut buf0: Vec<u8> = Vec::new();
    let mut buf1: Vec<u8> = Vec::new();
    let mut tokens: Vec<u8> = Vec::with_capacity(bs);
    // `model_id = 3` 的初值来自内嵌全局表；显式 `prior`（离线实验）优先。
    let prior_eff: Option<&[u16]> = match prior {
        Some(p) => Some(p),
        None if spec.id == 3 => Some(model3_table()),
        None => None,
    };
    let mut probs = model::Probs::new(spec.n_ctx(), spec.n_slot);
    probs.init_from(prior_eff);
    let mut anchor_buf: Vec<u32> = Vec::new();
    let sync = cfg.sync_samples as usize;

    for b in 0..n_blocks {
        let start = b * bs;
        let m = (n - start).min(bs);
        let blk = &adc[start..start + m];

        // sync 点：概率表硬重置（文件首 b==0 天然在 sync 边界）
        if sync != 0 && start % sync == 0 {
            probs.init_from(prior_eff);
        }

        // 块内锚点（全局 → 块内偏移）+ prev_anchor_gap
        anchor_buf.clear();
        if !anchors_all.is_empty() {
            let end = start as u64 + m as u64;
            let lo = anchors_all.partition_point(|&a| (a as u64) < start as u64);
            for &a in &anchors_all[lo..] {
                if (a as u64) >= end {
                    break;
                }
                anchor_buf.push(a - start as u32);
            }
        }
        let prev_gap = if anchors_all.is_empty() || anchor_buf.is_empty() && b == 0 {
            let before = anchors_all.partition_point(|&a| (a as u64) < start as u64);
            if before == 0 {
                NO_PREV_GAP
            } else {
                let gap = start as u64 - anchors_all[before - 1] as u64;
                if gap >= NO_PREV_GAP as u64 {
                    NO_PREV_GAP
                } else {
                    gap as u16
                }
            }
        } else {
            let before = anchors_all.partition_point(|&a| (a as u64) < start as u64);
            if before == 0 {
                NO_PREV_GAP
            } else {
                let gap = start as u64 - anchors_all[before - 1] as u64;
                if gap >= NO_PREV_GAP as u64 {
                    NO_PREV_GAP
                } else {
                    gap as u16
                }
            }
        };

        // 先按 mode0 编码（推进概率状态）
        buf0.clear();
        let snapshot = if cfg.ltp && anchor_buf.len() >= 2 {
            Some(probs.clone())
        } else {
            None
        };
        block::encode_block(
            &mut buf0,
            blk,
            MODE_DELTA,
            &anchor_buf,
            prev_gap,
            &spec,
            &mut tokens,
            &mut probs,
        );
        stats.trial_bytes_mode0 += buf0.len() as u64;

        let mut chosen_is_1 = false;
        if let Some(snap) = snapshot {
            // 试算 mode1（用副本，不污染真实状态）
            let mut trial = snap.clone();
            buf1.clear();
            block::encode_block(
                &mut buf1,
                blk,
                MODE_LTP,
                &anchor_buf,
                prev_gap,
                &spec,
                &mut tokens,
                &mut trial,
            );
            stats.trial_bytes_mode1 += buf1.len() as u64;
            if buf1.len() < buf0.len() {
                // 选定 mode1：用快照重放一次，得到正确的概率状态
                let mut real = snap;
                buf1.clear();
                block::encode_block(
                    &mut buf1,
                    blk,
                    MODE_LTP,
                    &anchor_buf,
                    prev_gap,
                    &spec,
                    &mut tokens,
                    &mut real,
                );
                probs = real;
                chosen_is_1 = true;
                stats.saved_by_mode1 += (buf0.len() - buf1.len()) as u64;
            }
        }

        let (chosen, len) = if chosen_is_1 {
            stats.blocks_mode1 += 1;
            (&buf1, buf1.len())
        } else {
            stats.blocks_mode0 += 1;
            (&buf0, buf0.len())
        };
        stats.n_anchors += anchor_buf.len() as u64;
        stats.anchor_bytes += block::anchors_len(&anchor_buf) as u64;
        index.push(IndexEntry {
            n: m as u32,
            off: data.len() as u32,
            len: len as u32,
        });
        data.extend_from_slice(chosen);
    }
    stats.block_bytes = data.len() as u64;
    if let Some(out) = prior_out {
        out.clear();
        out.extend_from_slice(probs.snapshot());
    }
    stats.n_blocks = n_blocks as u32;

    // ---- 组装 ----
    let index_len = n_blocks * INDEX_ENTRY_LEN;
    let bitmap_len = bitmap.as_ref().map(|b| b.len()).unwrap_or(0);
    let mut out = Vec::with_capacity(HEADER_LEN + index_len + bitmap_len + data.len());
    out.resize(HEADER_LEN + index_len, 0);
    if let Some(body) = &bitmap {
        out.extend_from_slice(body);
    }
    out.extend_from_slice(&data);

    for (j, e) in index.iter().enumerate() {
        let p = HEADER_LEN + j * INDEX_ENTRY_LEN;
        out[p..p + 4].copy_from_slice(&e.n.to_le_bytes());
        out[p + 4..p + 8].copy_from_slice(&e.off.to_le_bytes());
        out[p + 8..p + 12].copy_from_slice(&e.len.to_le_bytes());
    }

    let flags: u16 = bitmap.is_some() as u16;
    {
        let h = &mut out[0..HEADER_LEN];
        h[0..8].copy_from_slice(&MAGIC);
        h[8..10].copy_from_slice(&VERSION.to_le_bytes());
        h[10..12].copy_from_slice(&flags.to_le_bytes());
        h[12..16].copy_from_slice(&fs_hz.to_le_bytes());
        h[16..24].copy_from_slice(&t0_unix_ms.to_le_bytes());
        h[24..28].copy_from_slice(&(n as u32).to_le_bytes());
        h[28..32].copy_from_slice(&cfg.block_samples.to_le_bytes());
        h[32..36].copy_from_slice(&(n_blocks as u32).to_le_bytes());
        h[36..40].copy_from_slice(&cfg.sync_samples.to_le_bytes());
        h[40..44].copy_from_slice(&(HEADER_LEN as u32).to_le_bytes());
        h[44..48].copy_from_slice(&(index_len as u32).to_le_bytes());
        h[48..52].copy_from_slice(&adc_min.to_le_bytes());
        h[52..56].copy_from_slice(&adc_max.to_le_bytes());
        h[56..60].copy_from_slice(&n_invalid.to_le_bytes());
        // 头部 `bins` 是 legacy `phase_bins`：
        //   * model_id=1 → 写 `phase_bins`（语义有效，解码端校验 0/16/32）；
        //   * model_id>=2 → **写 0**（字节无意义；参考实现 `ref_codec_m3.py` 硬编码 0，
        //     写别的值会让同内容的流多差 1 字节 bins + 4 字节 CRC，破坏"逐字节相同"）。
        h[60] = if spec.id == 1 {
            cfg.phase_bins.min(u8::MAX as u32) as u8
        } else {
            0
        };
        h[61] = spec.id;
        h[62..64].copy_from_slice(&0u16.to_le_bytes()); // reserved1
        h[64..68].copy_from_slice(&0u32.to_le_bytes()); // crc 稍后填
        h[68..72].copy_from_slice(&0u32.to_le_bytes()); // reserved2
    }
    let crc = crc32(&out[0..64]);
    out[64..68].copy_from_slice(&crc.to_le_bytes());
    Ok((out, stats))
}

// ---------------------------------------------------------------------------
// 解码
// ---------------------------------------------------------------------------

/// **只取 valid 位图**（不解码波形）。
///
/// 位图是容器里的旁信息（RLE），本来就不依赖 adc ⇒ 这条路径只做"头部 + 位图解析"，
/// 代价与位图长度成正比（几 KB），而不是"全量解码 ~400 ms + 21 MB"。
/// 浏览器首屏（`wasm::decodeL0Valid`）必须走这里。
///
/// 返回空 `Vec` = 容器里没有位图 = **全部有效**（与 `wasm` 侧语义一致）。
pub fn decode_l0_valid_only(buf: &[u8]) -> Result<Vec<u8>, L0Error> {
    let h = decode_l0_header(buf)?;
    if !h.has_valid_bitmap {
        return Ok(Vec::new());
    }
    let (v, _len) = decode_valid_bitmap(buf, h.after_index(), &h)?;
    Ok(v)
}

/// 全量解码。
pub fn decode_l0(buf: &[u8]) -> Result<DecodedL0, L0Error> {
    decode_l0_inner(buf, None)
}

/// 同 [`decode_l0`]，但用给定**先验概率表**初始化（必须与 `encode_l0_ex` 的 `prior` 一致）。
pub fn decode_l0_with_prior(
    buf: &[u8],
    prior: Option<&[u16]>,
) -> Result<DecodedL0, L0Error> {
    decode_l0_inner(buf, prior)
}

fn decode_l0_inner(buf: &[u8], prior: Option<&[u16]>) -> Result<DecodedL0, L0Error> {
    let h = decode_l0_header(buf)?;
    let bitmap_off = h.after_index();
    let (valid, bitmap_len) = if h.has_valid_bitmap {
        let (v, len) = decode_valid_bitmap(buf, bitmap_off, &h)?;
        (Some(v), len)
    } else {
        (None, 0)
    };
    let data_off = bitmap_off.checked_add(bitmap_len).ok_or(L0Error::BadIndex)?;
    let index = parse_index(buf, &h, data_off)?;

    let mut adc = vec![0i16; h.n_samples as usize];
    let spec = h.spec().ok_or(L0Error::UnsupportedModel(h.model_id as u32))?;
    // `model_id = 3` 的初值来自内嵌全局表；显式 `prior`（离线实验）优先。
    let prior_eff: Option<&[u16]> = match prior {
        Some(p) => Some(p),
        None if spec.id == 3 => Some(model3_table()),
        None => None,
    };
    let mut probs = model::Probs::new(spec.n_ctx(), spec.n_slot);
    probs.init_from(prior_eff);
    let mut anchors: Vec<u32> = Vec::new();
    let mut tokens: Vec<u8> = Vec::new();
    let sync = h.sync_samples as usize;
    let bs = h.block_samples as usize;
    let mut pos = 0usize;
    for (b, e) in index.iter().enumerate() {
        let start = b * bs;
        if sync != 0 && start % sync == 0 {
            probs.init_from(prior_eff);
        }
        let end = start + e.n as usize;
        let begin = data_off + e.off as usize;
        let slice = get(buf, begin, e.len as usize)?;
        block::decode_block(
            slice,
            &mut adc[start..end],
            &mut anchors,
            &spec,
            &mut tokens,
            &mut probs,
        )?;
        pos = end;
    }
    if pos != adc.len() {
        return Err(L0Error::BadIndex);
    }
    // adc_min/max 自检（损坏检测）
    if let (Some(&f), Some(&l)) = (adc.first(), adc.last()) {
        let mut cmin = f as i32;
        let mut cmax = l as i32;
        for &v in &adc {
            let v = v as i32;
            if v < cmin {
                cmin = v;
            } else if v > cmax {
                cmax = v;
            }
        }
        if cmin != h.adc_min || cmax != h.adc_max {
            return Err(L0Error::Corrupt("adc 范围与头部不符"));
        }
    }
    Ok(DecodedL0 {
        adc,
        t0_unix_ms: h.t0_unix_ms,
        fs_hz: h.fs_hz,
        valid,
    })
}

/// 随机访问：解出 `[start, start+len)`（与全量解码逐点相等）。
///
/// 从最近的 **sync 点**重放：`sync_start = (start / sync) * sync`（`sync == 0` 时从 0）。
/// 所以最坏代价 = 解 `start % sync + len` 个样本 ≈ 一个 sync 间隔（SPEC §5.2 预算 60 ms）。
pub fn decode_l0_window(buf: &[u8], start: u32, len: u32) -> Result<Vec<i16>, L0Error> {
    decode_window_inner(buf, start, len, None)
}

/// 同 [`decode_l0_window`]，但带先验概率表。
pub fn decode_l0_window_with_prior(
    buf: &[u8],
    start: u32,
    len: u32,
    prior: Option<&[u16]>,
) -> Result<Vec<i16>, L0Error> {
    decode_window_inner(buf, start, len, prior)
}

fn decode_window_inner(
    buf: &[u8],
    start: u32,
    len: u32,
    prior: Option<&[u16]>,
) -> Result<Vec<i16>, L0Error> {
    let h = decode_l0_header(buf)?;
    let end = (start as u64)
        .checked_add(len as u64)
        .ok_or(L0Error::BadIndex)?;
    if end > h.n_samples as u64 {
        return Err(L0Error::BadIndex);
    }
    if len == 0 {
        return Ok(Vec::new());
    }
    // 窗口长度也要夹住：`len` 来自调用方，但进 `with_capacity` 前先按 n_samples 收敛，
    // 避免 "len=4G 但文件很小" 提前分配巨大缓冲。
    let cap = (len as usize).min(h.n_samples as usize);
    let bitmap_off = h.after_index();
    let bitmap_len = if h.has_valid_bitmap {
        let n_runs = rd_u32(buf, bitmap_off)? as usize;
        4usize
            .checked_add(n_runs.checked_mul(4).ok_or(L0Error::BadIndex)?)
            .ok_or(L0Error::BadIndex)?
    } else {
        0
    };
    let data_off = bitmap_off.checked_add(bitmap_len).ok_or(L0Error::BadIndex)?;
    let index = parse_index(buf, &h, data_off)?;

    let bs = h.block_samples as usize;
    let spec = h.spec().ok_or(L0Error::UnsupportedModel(h.model_id as u32))?;
    let sync = h.sync_samples as usize;

    // 从 sync 点开始重放
    // 重放起点必须是"块起点 且 该块起点是 reset 点（`block_start % sync == 0`）"。
    // `sync` 是 block 的整数倍时它就是 `(start/sync)*sync`；`sync <= block` 时退化为"每个块重置"，
    // 这里统一用"从目标块往回找第一个 reset 块"的写法，避免边界情况解错。
    let last_block = ((end as usize) - 1) / bs;
    let mut first_block = (start as usize) / bs;
    if sync != 0 {
        while first_block > 0 && (first_block * bs) % sync != 0 {
            first_block -= 1;
        }
    } else {
        first_block = 0;
    }
    if last_block >= index.len() {
        return Err(L0Error::BadIndex);
    }

    // `model_id = 3` 的初值来自内嵌全局表；显式 `prior`（离线实验）优先。
    let prior_eff: Option<&[u16]> = match prior {
        Some(p) => Some(p),
        None if spec.id == 3 => Some(model3_table()),
        None => None,
    };
    // 复用线程内缓存的 probs（model 3 是 455 KB，不能每次窗口都重新分配 + 清零）
    let mut probs = match WINDOW_PROBS.with(|c| c.borrow_mut().take()) {
        Some(p) if p.shape() == (spec.n_ctx(), spec.n_slot) => p,
        _ => model::Probs::new(spec.n_ctx(), spec.n_slot),
    };
    probs.init_from(prior_eff);
    let mut anchors: Vec<u32> = Vec::new();
    let mut tokens: Vec<u8> = Vec::new();
    let mut tmp: Vec<i16> = vec![0i16; bs.min(h.n_samples as usize).max(1)];
    let mut out: Vec<i16> = Vec::with_capacity(cap);

    for b in first_block..=last_block {
        let blk_start = b * bs;
        if sync != 0 && blk_start % sync == 0 {
            probs.init_from(prior_eff);
        }
        let e = &index[b];
        let m = e.n as usize;
        let tmp_slice = tmp.get_mut(..m).ok_or(L0Error::BadIndex)?;
        let begin = data_off + e.off as usize;
        let slice = get(buf, begin, e.len as usize)?;
        block::decode_block(
            slice,
            tmp_slice,
            &mut anchors,
            &spec,
            &mut tokens,
            &mut probs,
        )?;
        let blk_end = blk_start + m;
        let s = (start as usize).max(blk_start);
        let t = (end as usize).min(blk_end);
        if s < t {
            out.extend_from_slice(&tmp_slice[s - blk_start..t - blk_start]);
        }
    }
    if out.len() != len as usize {
        return Err(L0Error::BadIndex);
    }
    // 还回缓存（形状已匹配；下次窗口直接复用，避免 455 KB 反复分配）
    WINDOW_PROBS.with(|c| *c.borrow_mut() = Some(probs));
    Ok(out)
}

/// 校验 `ts` 与派生网格 `t0 + i*(1000/fs)` 完全一致（SPEC §3 要求不静默降级）。
pub fn check_regular_ts(t0_unix_ms: i64, fs_hz: u32, ts: &[i64]) -> Result<(), L0Error> {
    if fs_hz == 0 || 1000 % fs_hz != 0 {
        return Err(L0Error::BadHeader("fs_hz 必须整除 1000"));
    }
    let step = (1000 / fs_hz) as i64;
    for (i, &v) in ts.iter().enumerate() {
        let want = t0_unix_ms
            .checked_add((i as i64).checked_mul(step).ok_or(L0Error::BadIndex)?)
            .ok_or(L0Error::BadIndex)?;
        if v != want {
            return Err(L0Error::IrregularTimestamps);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_adc(n: usize) -> Vec<i16> {
        (0..n)
            .map(|i| {
                let phase = i % 61;
                let spike = if phase < 4 { (phase as i16) * 400 } else { 0 };
                (100 + spike + ((i * 7) % 11) as i16 - 5) as i16
            })
            .collect()
    }

    fn anchors_of(n: usize) -> Vec<u32> {
        (0..n as u32).step_by(61).collect()
    }

    #[test]
    fn crc32_known_value() {
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    /// 相位桶数 × 边界长度 × sync 组合都必须无损。
    #[test]
    fn roundtrip_matrix() {
        for bins in [0u32, 16, 32] {
            for sync in [0u32, 4096, 65_536] {
                for n in [0usize, 1, 2, 3, 4095, 4096, 4097, 70_000] {
                    let adc = sample_adc(n);
                    let anc = anchors_of(n);
                    let cfg = L0Config {
                        block_samples: 4096,
                        sync_samples: sync,
                        phase_bins: bins,
                        model: L0_MODEL_ID,
                        ltp: false,
                    };
                    let bytes = encode_l0(&adc, 1234, 125, Some(&anc), &cfg).unwrap();
                    let dec = decode_l0(&bytes).unwrap();
                    assert_eq!(dec.adc, adc, "bins={bins} sync={sync} n={n}");
                    assert_eq!(dec.t0_unix_ms, 1234);
                    let all = decode_l0_window(&bytes, 0, n as u32).unwrap();
                    assert_eq!(all, adc);
                    if n > 10 {
                        let w = decode_l0_window(&bytes, 3, 7).unwrap();
                        assert_eq!(w, &adc[3..10]);
                    }
                }
            }
        }
    }

    /// 窗口必须与全量切片一致（跨块、跨 sync 点、尾部）。
    #[test]
    fn window_matches_full() {
        let n = 300_000;
        let adc = sample_adc(n);
        let anc = anchors_of(n);
        let cfg = L0Config {
            block_samples: 65_536,
            sync_samples: 131_072,
            phase_bins: 16,
            model: L0_MODEL_ID,
            ltp: false,
        };
        let bytes = encode_l0(&adc, 0, 125, Some(&anc), &cfg).unwrap();
        let full = decode_l0(&bytes).unwrap().adc;
        assert_eq!(full, adc);
        let mut s = 1u32;
        while s < n as u32 {
            let len = (s % 40_000 + 1).min(n as u32 - s);
            let w = decode_l0_window(&bytes, s, len).unwrap();
            assert_eq!(w, &full[s as usize..(s + len) as usize], "start={s} len={len}");
            s = s * 3 + 7;
        }
    }

    #[test]
    fn roundtrip_ltp() {
        let adc = sample_adc(20_000);
        let anc = anchors_of(20_000);
        let cfg = L0Config {
            block_samples: 4096,
            sync_samples: 0,
            phase_bins: 16,
            model: L0_MODEL_ID,
            ltp: true,
        };
        let (bytes, stats) = encode_l0_with_valid(&adc, None, 0, 125, Some(&anc), &cfg).unwrap();
        assert_eq!(decode_l0(&bytes).unwrap().adc, adc);
        assert_eq!(stats.blocks_mode0 + stats.blocks_mode1, stats.n_blocks);
    }

    #[test]
    fn timestamps_helper() {
        let ts: Vec<i64> = (0..1000).map(|i| 1_000_000 + i * 8).collect();
        assert!(check_regular_ts(1_000_000, 125, &ts).is_ok());
        let mut bad = ts.clone();
        bad[500] += 1;
        assert_eq!(
            check_regular_ts(1_000_000, 125, &bad),
            Err(L0Error::IrregularTimestamps)
        );
    }

    #[test]
    fn valid_bitmap_shapes() {
        let cases: Vec<(&str, Vec<u8>)> = vec![
            (
                "尾部 padding",
                {
                    let mut v = vec![1u8; 300];
                    for x in v.iter_mut().skip(200) {
                        *x = 0;
                    }
                    v
                },
            ),
            (
                "首点无效",
                {
                    let mut v = vec![0u8; 4];
                    v.extend(std::iter::repeat(1u8).take(296));
                    v
                },
            ),
            ("全无效", vec![0u8; 100]),
        ];
        for (name, valid) in cases {
            let n = valid.len();
            let mut adc = sample_adc(n);
            for (i, &v) in valid.iter().enumerate() {
                if v == 0 {
                    adc[i] = PAD_ADC;
                }
            }
            let cfg = L0Config::with_block_samples(4096);
            let (bytes, _) = encode_l0_with_valid(&adc, Some(&valid), 0, 125, None, &cfg).unwrap();
            let dec = decode_l0(&bytes).unwrap();
            assert_eq!(dec.adc, adc, "{name}");
            assert_eq!(dec.valid.as_deref(), Some(&valid[..]), "{name}");
        }
    }

    #[test]
    fn padding_derived_valid() {
        let mut adc = sample_adc(5000);
        for v in adc.iter_mut().skip(4000) {
            *v = PAD_ADC;
        }
        let bytes = encode_l0(&adc, 0, 125, None, &L0Config::default()).unwrap();
        let dec = decode_l0(&bytes).unwrap();
        assert_eq!(dec.adc, adc);
        let v = dec.valid.expect("应有位图");
        assert!(v[..4000].iter().all(|&x| x == 1));
        assert!(v[4000..].iter().all(|&x| x == 0));
    }

    #[test]
    fn rejects_bad_config_and_anchors() {
        let adc = sample_adc(100);
        assert!(encode_l0(&adc, 0, 0, None, &L0Config::default()).is_err());
        assert!(encode_l0(&adc, 0, 128, None, &L0Config::default()).is_err());
        assert!(encode_l0(&adc, 0, 125, None, &L0Config::with_block_samples(0)).is_err());
        // `sync` 不再要求是 block 的整数倍：只在块起点生效，`sync < block` ⇒ 每块重置
        let ok = L0Config {
            block_samples: 4096,
            sync_samples: 1000,
            ..L0Config::default()
        };
        assert!(encode_l0(&adc, 0, 125, None, &ok).is_ok());
        // phase_bins 越界
        // phase_bins 只对历史档（model=1）有意义
        assert!(encode_l0(
            &adc,
            0,
            125,
            None,
            &L0Config {
                model: 1,
                phase_bins: 64,
                ..L0Config::default()
            }
        )
        .is_err());
        // 锚点非升序
        assert!(encode_l0(&adc, 0, 125, Some(&[10, 5]), &L0Config::default()).is_err());
        // 锚点越界被忽略
        let b = encode_l0(&adc, 0, 125, Some(&[0, 50, 99, 100, 200]), &L0Config::default())
            .unwrap();
        assert_eq!(decode_l0(&b).unwrap().adc, adc);
    }

    #[test]
    fn header_field_roundtrip() {
        let adc = sample_adc(12_345);
        let anchors: Vec<u32> = vec![5, 66, 127, 400, 12_300];
        // 这个用例专门验**历史档（相位）**的头部字段：phase_bins 只有 model=1 才写进头
        let cfg = L0Config {
            block_samples: 4096,
            sync_samples: 8192,
            phase_bins: 32,
            model: 1,
            ltp: false,
        };
        let bytes = encode_l0(&adc, -86_400_000, 125, Some(&anchors), &cfg).unwrap();
        let h = decode_l0_header(&bytes).unwrap();
        assert_eq!(h.version, VERSION);
        assert_eq!(h.fs_hz, 125);
        assert_eq!(h.t0_unix_ms, -86_400_000);
        assert_eq!(h.n_samples as usize, adc.len());
        assert_eq!(h.adc_min, *adc.iter().min().unwrap() as i32);
        assert_eq!(h.adc_max, *adc.iter().max().unwrap() as i32);
        assert_eq!(h.phase_bins, 32);
        assert_eq!(h.sync_samples, 8192);
        assert_eq!(h.n_ctx(), n_ctx(32));
        assert_eq!(h.index_off, HEADER_LEN as u32);
        assert_eq!(h.index_len as usize, h.n_blocks as usize * INDEX_ENTRY_LEN);
    }

    #[test]
    fn large_block_roundtrip() {
        let n = 600_000;
        let adc = sample_adc(n);
        let anc = anchors_of(n);
        for bs in [65_536u32, 262_144] {
            let cfg = L0Config {
                block_samples: bs,
                sync_samples: 0,
                phase_bins: 16,
                model: L0_MODEL_ID,
                ltp: false,
            };
            let bytes = encode_l0(&adc, 0, 125, Some(&anc), &cfg).unwrap();
            let dec = decode_l0(&bytes).unwrap();
            assert_eq!(dec.adc, adc, "bs={bs}");
            let w = decode_l0_window(&bytes, 260_000, 10_000).unwrap();
            assert_eq!(w, &adc[260_000..270_000]);
        }
    }
}
