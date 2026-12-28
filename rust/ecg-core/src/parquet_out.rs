//! parquet 序列化：6 个对象（L0 signal / L1 events / 4 张 L2）。
//!
//! 编码契约（**强制**，见 `docs/cloud-native-plan.md` §7 与 `nk2/SPEC.md` §1.1）：
//!
//! | 项 | 值 |
//! |---|---|
//! | compression | `ZSTD` level **3**（`signal` 列用 **1**；本地 Python 湖仍是 9，见下方常量注释） |
//! | dictionary | **关闭**（`set_dictionary_enabled(false)`） |
//! | 整数列 | `DELTA_BINARY_PACKED`（经 `WriterProperties::set_column_encoding`，**不是**列写入器方法） |
//! | row group | 20 分钟（`125*60*20 = 150_000` 行） |
//!
//! 用低层 `SerializedFileWriter`（不依赖 arrow），编码参数完全可控。
//!
//! 列名/顺序/物理类型与 `data/` 下的 Python 产物逐列一致（用 DuckDB `DESCRIBE` 核对，
//! 见 `tests/parquet_contract.rs` 与 `tests/verify_parquet_duckdb.py`）：
//!
//! * 时间戳列 = `INT64` + `LogicalType::Timestamp`。**带时区**（`is_adjusted_to_u_t_c: true`）
//!   才会映射成 DuckDB 的 `TIMESTAMP WITH TIME ZONE`；`computed_at` 是裸 `TIMESTAMP`。
//!   单位按 `data/` 逐列匹配（signal `ts`=ms、`events.r_peak_ts`=ns、`hr_1min.ts`=us、
//!   其余时序表 ns、`computed_at`=us）——单位只影响 parquet 的 logical 标注，DuckDB 侧
//!   都映射为同一类时间戳。
//! * `adc` = `INT32` + `Integer(16, signed)` ⇒ DuckDB `SMALLINT`（parquet 无 INT16 物理类型）。
//! * 字符串 = `BYTE_ARRAY` + `String`。
//! * `record_id` **不写进文件**（hive 分区目录名承载，与 `data/` 一致）。
//!
//! 内存约束：`signal` 是 10⁷ 量级行，**不物化列向量**，按 row group 逐块生成；
//! 其余 5 张表行数 ≤10⁵，物化后一次写完。

use std::sync::Arc;

use parquet::basic::{Compression, Encoding, LogicalType, Repetition, TimeUnit, ZstdLevel};
use parquet::data_type::{BoolType, ByteArray, ByteArrayType, DoubleType, FloatType, Int32Type, Int64Type};
use parquet::file::properties::{WriterProperties, WriterVersion};
use parquet::file::writer::{SerializedColumnWriter, SerializedFileWriter};
use parquet::schema::types::{ColumnPath, Type};
use parquet::errors::ParquetError;

use crate::metrics::{
    compute, Hr1MinRow, Hrv5MinRow, HourlyRow, MetricsTables, RecordSummaryRow, FORMULA_VERSION,
};
use crate::types::{Beats, ParquetBundle, Record};
use crate::EVENTS_VERSION;

/// 一条记录的全部产物（= R2 键里的目录名），顺序即 bundle 顺序。
///
/// `signal` **不再是 parquet**：L0 波形走自研 ECGL0 容器（见 [`write_signal_l0`]），
/// 只有 events 与 4 张 metrics 用 parquet。
pub const TABLES: [&str; 6] = [
    "signal",
    "events",
    "hr_1min",
    "hrv_5min",
    "hourly",
    "record_summary",
];

/// 真正用 parquet 序列化的表（`TABLES` 去掉 `signal`）。
///
/// 需要遍历"parquet 表"时用这个，别用 `TABLES`——后者含 ECGL0 的 signal，
/// 拿去做 parquet schema/编码检查会直接失败。
pub const PARQUET_TABLES: [&str; 5] = [
    "events",
    "hr_1min",
    "hrv_5min",
    "hourly",
    "record_summary",
];

/// row group 行数：20 分钟 × 125 Hz。
pub const ROW_GROUP_ROWS: usize = 125 * 60 * 20;

/// ZSTD 压缩级别：**3**（云端选择，2026-10-30 定）。
///
/// 为什么用 3 而不是 `nk2/SPEC.md` §1.1 里的 9：
/// 浏览器是**单线程**跑 wasm 的，24 h 记录的入库时间大部分花在 zstd 上。
/// 实测（`bench_stages`，24 h 记录 / 10,758,750 点）：
///
/// | level | signal 体积 | signal 编码 | 全流程总计 |
/// |---|---|---|---|
/// | 1 | 14,062,168 B | 238 ms | 1,089 ms |
/// | **3** | **14,046,914 B** | **423 ms** | **1,304 ms** |
/// | 9 | 14,035,844 B | 2,650 ms | 3,862 ms |
///
/// level 3 比 9 **快 2.96×，体积只大 0.079%**（14 MB 里 11 KB）。
/// 原因：ADC 边际熵约 8.6 bit，本身就近乎不可压缩，高 level 找不到额外冗余，纯烧 CPU。
/// 端到端（浏览器真实入库 24 h 记录）：**5.2 s → 2.42 s**。
///
/// 为什么这不算破坏「与本地 Python 湖对齐」：parquet **不记录压缩级别**，
/// 只有 codec（`ZSTD`）、encoding、schema、row group 进元数据 —— 这几项两端完全一致，
/// DuckDB 读法、查询计划、列类型都没区别，唯一可观察差异是文件大小（0.08%）。
/// 本地 Python 批处理没有延迟压力，仍是 9（`nk2/SPEC.md` §1.1 未改）。
///
/// **不要**把这个做成环境变量开关：那会让"同一份代码产出的数据规格"变成隐式运行时状态。
pub const ZSTD_LEVEL: i32 = 3;

/// `signal` 曾经有单独的 level（1），因为它的 99.7% 字节是 `adc` 一列、
/// 经 `DELTA_BINARY_PACKED` 后已近似不可压。**现在 signal 不走 parquet 了**
/// （ECGL0 容器，见 [`write_signal_l0`]），所以这个常量已删除；
/// 保留这行注释是为了让后来者知道"为什么这里少了一个常量"。

/// 历史契约值（`nk2/SPEC.md` §1.1 的 1.268 B/点 基准按 level 9 标的）。
pub const ZSTD_LEVEL_CONTRACT: i32 = 9;

/// 某张表生效的 zstd level（显式表名判断，**不读环境变量**）。
///
/// signal 不经这里（它是 ECGL0），所以这个函数只服务 5 张 parquet 表。
fn level_for(_table: &str) -> i32 {
    ZSTD_LEVEL
}

/// 把 level 变成 parquet 的 `Compression`。
fn zstd(level: i32) -> Result<Compression, String> {
    Ok(Compression::ZSTD(
        ZstdLevel::try_new(level).map_err(|e| e.to_string())?,
    ))
}
// ---------------------------------------------------------------------------
// 列描述
// ---------------------------------------------------------------------------

/// 列的物理/logical 类型。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind {
    /// `INT32` + `Integer(16, signed)` ⇒ DuckDB `SMALLINT`。
    SmallInt,
    /// `INT32` ⇒ `INTEGER`。
    Int32,
    /// `INT64` ⇒ `BIGINT`。
    Int64,
    /// `FLOAT` ⇒ `FLOAT`。
    Float32,
    /// `DOUBLE` ⇒ `DOUBLE`。
    Float64,
    /// `BOOLEAN` ⇒ `BOOLEAN`。
    Bool,
    /// `BYTE_ARRAY` + `String` ⇒ `VARCHAR`。
    Utf8,
    /// `INT64` + `Timestamp(utc, ms)` ⇒ `TIMESTAMP WITH TIME ZONE`。
    TsUtcMs,
    /// `INT64` + `Timestamp(utc, us)` ⇒ `TIMESTAMP WITH TIME ZONE`。
    TsUtcUs,
    /// `INT64` + `Timestamp(utc, ns)` ⇒ `TIMESTAMP WITH TIME ZONE`。
    TsUtcNs,
    /// `INT64` + `Timestamp(naive, us)` ⇒ `TIMESTAMP`（无时区）。
    TsNaiveUs,
}

impl Kind {
    fn is_integer(self) -> bool {
        matches!(
            self,
            Kind::SmallInt
                | Kind::Int32
                | Kind::Int64
                | Kind::TsUtcMs
                | Kind::TsUtcUs
                | Kind::TsUtcNs
                | Kind::TsNaiveUs
        )
    }

    fn physical(self) -> parquet::basic::Type {
        use parquet::basic::Type as P;
        match self {
            Kind::SmallInt | Kind::Int32 => P::INT32,
            Kind::Int64
            | Kind::TsUtcMs
            | Kind::TsUtcUs
            | Kind::TsUtcNs
            | Kind::TsNaiveUs => P::INT64,
            Kind::Float32 => P::FLOAT,
            Kind::Float64 => P::DOUBLE,
            Kind::Bool => P::BOOLEAN,
            Kind::Utf8 => P::BYTE_ARRAY,
        }
    }

    fn logical(self) -> Option<LogicalType> {
        match self {
            Kind::SmallInt => Some(LogicalType::Integer {
                bit_width: 16,
                is_signed: true,
            }),
            Kind::Utf8 => Some(LogicalType::String),
            Kind::TsUtcMs => Some(LogicalType::Timestamp {
                is_adjusted_to_u_t_c: true,
                unit: TimeUnit::MILLIS,
            }),
            Kind::TsUtcUs => Some(LogicalType::Timestamp {
                is_adjusted_to_u_t_c: true,
                unit: TimeUnit::MICROS,
            }),
            Kind::TsUtcNs => Some(LogicalType::Timestamp {
                is_adjusted_to_u_t_c: true,
                unit: TimeUnit::NANOS,
            }),
            Kind::TsNaiveUs => Some(LogicalType::Timestamp {
                is_adjusted_to_u_t_c: false,
                unit: TimeUnit::MICROS,
            }),
            _ => None,
        }
    }

    /// 该 kind 的行值是否按「Unix 毫秒」存放（写盘时再按 unit 换算）。
    fn from_ms(self) -> Option<(bool, i64)> {
        match self {
            Kind::TsUtcMs => Some((true, 1)),
            Kind::TsUtcUs => Some((true, 1_000)),
            Kind::TsUtcNs => Some((true, 1_000_000)),
            Kind::TsNaiveUs => Some((false, 1_000)),
            _ => None,
        }
    }
}

/// 列数据（可空；`None` ⇒ definition level 0 ⇒ parquet NULL）。
pub(crate) enum ColData {
    I16(Vec<Option<i16>>),
    I32(Vec<Option<i32>>),
    I64(Vec<Option<i64>>),
    F32(Vec<Option<f32>>),
    F64(Vec<Option<f64>>),
    Bool(Vec<Option<bool>>),
    Str(Vec<Option<String>>),
}

pub(crate) struct Col {
    name: &'static str,
    kind: Kind,
    data: ColData,
}

impl Col {
    fn new(name: &'static str, kind: Kind, data: ColData) -> Self {
        Self { name, kind, data }
    }

    fn len(&self) -> usize {
        match &self.data {
            ColData::I16(v) => v.len(),
            ColData::I32(v) => v.len(),
            ColData::I64(v) => v.len(),
            ColData::F32(v) => v.len(),
            ColData::F64(v) => v.len(),
            ColData::Bool(v) => v.len(),
            ColData::Str(v) => v.len(),
        }
    }

    /// 全 NULL 列（`§8 暂 NULL` 用这个，保证列存在且类型正确）。
    #[allow(dead_code)]
    fn nulls(name: &'static str, kind: Kind, n: usize) -> Self {
        let data = match kind {
            Kind::SmallInt | Kind::Int32 => ColData::I32(vec![None; n]),
            Kind::Int64
            | Kind::TsUtcMs
            | Kind::TsUtcUs
            | Kind::TsUtcNs
            | Kind::TsNaiveUs => ColData::I64(vec![None; n]),
            Kind::Float32 => ColData::F32(vec![None; n]),
            Kind::Float64 => ColData::F64(vec![None; n]),
            Kind::Bool => ColData::Bool(vec![None; n]),
            Kind::Utf8 => ColData::Str(vec![None; n]),
        };
        Self::new(name, kind, data)
    }
}

// 各类型的构造辅助（把行放到列里，顺序即 parquet 物理列顺序）

#[allow(dead_code)] // 仅单测用到，保留以便统一列构造
fn c_smallint(name: &'static str, v: Vec<Option<i16>>) -> Col {
    Col::new(name, Kind::SmallInt, ColData::I16(v))
}

fn c_i32(name: &'static str, v: Vec<Option<i32>>) -> Col {
    Col::new(name, Kind::Int32, ColData::I32(v))
}

fn c_i64(name: &'static str, v: Vec<Option<i64>>) -> Col {
    Col::new(name, Kind::Int64, ColData::I64(v))
}

fn c_f32(name: &'static str, v: Vec<Option<f32>>) -> Col {
    Col::new(name, Kind::Float32, ColData::F32(v))
}

fn c_f64(name: &'static str, v: Vec<Option<f64>>) -> Col {
    Col::new(name, Kind::Float64, ColData::F64(v))
}

fn c_bool(name: &'static str, v: Vec<Option<bool>>) -> Col {
    Col::new(name, Kind::Bool, ColData::Bool(v))
}

fn c_str(name: &'static str, v: Vec<Option<String>>) -> Col {
    Col::new(name, Kind::Utf8, ColData::Str(v))
}

#[allow(dead_code)] // 仅单测/未来 signal 复用
fn c_ts_utc_ms(name: &'static str, v: Vec<Option<i64>>) -> Col {
    Col::new(name, Kind::TsUtcMs, ColData::I64(v))
}

fn c_ts_utc_us(name: &'static str, v: Vec<Option<i64>>) -> Col {
    Col::new(name, Kind::TsUtcUs, ColData::I64(v))
}

fn c_ts_utc_ns(name: &'static str, v: Vec<Option<i64>>) -> Col {
    Col::new(name, Kind::TsUtcNs, ColData::I64(v))
}

fn c_ts_naive_us(name: &'static str, v: Vec<Option<i64>>) -> Col {
    Col::new(name, Kind::TsNaiveUs, ColData::I64(v))
}

fn c_version(name: &'static str, n: usize) -> Col {
    c_str(name, vec![Some(FORMULA_VERSION.to_string()); n])
}

// ---------------------------------------------------------------------------
// 写盘：schema / properties / row group
// ---------------------------------------------------------------------------

fn primitive(c: &Col) -> Result<Arc<Type>, String> {
    let physical = c.kind.physical();
    let mut b = Type::primitive_type_builder(c.name, physical)
        .with_repetition(Repetition::OPTIONAL);
    if let Some(l) = c.kind.logical() {
        b = b.with_logical_type(Some(l));
    }
    b.build().map(Arc::new).map_err(|e| e.to_string())
}

fn schema_of(cols: &[Col]) -> Result<Arc<Type>, String> {
    let fields = cols
        .iter()
        .map(primitive)
        .collect::<Result<Vec<_>, String>>()?;
    Ok(Arc::new(
        Type::group_type_builder("schema")
            .with_fields(fields)
            .build()
            .map_err(|e| e.to_string())?,
    ))
}

fn writer_properties(cols: &[Col], level: i32) -> Result<WriterProperties, String> {
    let mut b = WriterProperties::builder()
        .set_compression(zstd(level)?)
        .set_dictionary_enabled(false)
        .set_writer_version(WriterVersion::PARQUET_2_0)
        .set_max_row_group_size(ROW_GROUP_ROWS)
        .set_created_by(format!("ecg-core {}", crate::METRICS_VERSION));
    // 整数列（含时间戳）统一 DELTA_BINARY_PACKED
    for c in cols {
        if c.kind.is_integer() {
            b = b.set_column_encoding(ColumnPath::from(c.name), Encoding::DELTA_BINARY_PACKED);
        }
    }
    Ok(b.build())
}

fn perr(e: ParquetError) -> String {
    e.to_string()
}

/// 取 `start..end` 的 definition levels（1 = 有值）。
fn def_levels(is_some: impl Iterator<Item = bool>) -> Vec<i16> {
    is_some.map(|b| if b { 1 } else { 0 }).collect()
}

fn write_col_chunk(
    cw: &mut SerializedColumnWriter<'_>,
    col: &Col,
    start: usize,
    end: usize,
) -> Result<(), String> {
    match (&col.data, col.kind) {
        (ColData::I16(v), _) => {
            let vals: Vec<i32> = v[start..end].iter().flatten().map(|&x| x as i32).collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<Int32Type>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::I32(v), _) => {
            let vals: Vec<i32> = v[start..end].iter().flatten().copied().collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<Int32Type>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::I64(v), kind) => {
            let scale = kind.from_ms().map(|(_, s)| s).unwrap_or(1);
            let mut vals: Vec<i64> = Vec::with_capacity(end - start);
            if scale == 1 {
                vals.extend(v[start..end].iter().flatten().copied());
            } else {
                for x in v[start..end].iter().flatten() {
                    vals.push(x.saturating_mul(scale));
                }
            }
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<Int64Type>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::F32(v), _) => {
            let vals: Vec<f32> = v[start..end].iter().flatten().copied().collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<FloatType>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::F64(v), _) => {
            let vals: Vec<f64> = v[start..end].iter().flatten().copied().collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<DoubleType>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::Bool(v), _) => {
            let vals: Vec<bool> = v[start..end].iter().flatten().copied().collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<BoolType>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
        (ColData::Str(v), _) => {
            let vals: Vec<ByteArray> = v[start..end]
                .iter()
                .flatten()
                .map(|s| ByteArray::from(s.as_str()))
                .collect();
            let defs = def_levels(v[start..end].iter().map(|x| x.is_some()));
            cw.typed::<ByteArrayType>()
                .write_batch(&vals, Some(&defs), None)
                .map_err(perr)?;
        }
    }
    Ok(())
}

/// 通用写盘：按 `ROW_GROUP_ROWS` 切 row group。
fn write_columns(cols: Vec<Col>, level: i32) -> Result<Vec<u8>, String> {
    if cols.is_empty() {
        return Err("空列表：至少需要一列".to_string());
    }
    let n_rows = cols[0].len();
    for c in &cols {
        if c.len() != n_rows {
            return Err(format!(
                "列 {} 长度 {} 与首列 {} 不一致",
                c.name,
                c.len(),
                n_rows
            ));
        }
    }
    let schema = schema_of(&cols)?;
    let props = Arc::new(writer_properties(&cols, level)?);
    let mut buf: Vec<u8> = Vec::new();
    {
        let mut w = SerializedFileWriter::new(&mut buf, schema, props).map_err(perr)?;
        let mut start = 0usize;
        while start < n_rows {
            let end = (start + ROW_GROUP_ROWS).min(n_rows);
            let mut rg = w.next_row_group().map_err(perr)?;
            for c in &cols {
                let mut cw = rg
                    .next_column()
                    .map_err(perr)?
                    .ok_or_else(|| format!("列 {} 取写入器失败", c.name))?;
                write_col_chunk(&mut cw, c, start, end)?;
                cw.close().map_err(perr)?;
            }
            rg.close().map_err(perr)?;
            start = end;
        }
        w.close().map_err(perr)?;
    }
    Ok(buf)
}

// ---------------------------------------------------------------------------
// L0 signal：ECGL0 容器（不再是 parquet）
// ---------------------------------------------------------------------------

/// L0 波形 → ECGL0 码流（signal 层的**唯一**产出）。
///
/// 为什么换掉 parquet：ADC 列经 `DELTA_BINARY_PACKED` 后已是 ~10.34 bit/点的
/// 近似不可压比特流，zstd 只能再省 2.5%，而 ECGL0 用模型化上下文算术编码做到
/// 1.93×（14 条真实记录 31.3 MB → 60.3 MB 这个方向反过来：parquet 14.05 MB/条 →
/// ECGL0 约 7.3 MB/条），并原生支持按窗口随机访问（看板只需要 30 s）。
///
/// 锚点直接取 `beats.beats[].peak_index`（样本下标），**不做时间→下标换算**：
/// 锚点只是提高压缩率的旁信息，换算会引入舍入，导致同一份数据两次编码产出不同字节。
///
/// 配置只能走 [`crate::l0::encode_record_signal`]（内部用 `L0Config::auto_for`），
/// 保证浏览器（wasm）与 CLI 产出相同字节。
pub fn write_signal_l0(rec: &Record, beats: &Beats) -> Result<Vec<u8>, String> {
    let anchors: Vec<u32> = beats.beats.iter().map(|b| b.peak_index).collect();
    let anchors = if anchors.is_empty() {
        None
    } else {
        Some(anchors.as_slice())
    };
    crate::l0::encode_record_signal(&rec.adc, rec.meta.t0_unix_ms, rec.meta.fs, anchors)
        .map_err(|e| format!("signal: ECGL0 编码失败: {e}"))
}

// ---------------------------------------------------------------------------
// L1 events
// ---------------------------------------------------------------------------

/// `events` 的列（顺序与 `data/events` 一致）。
///
/// 只输出 `rr_ms` 有限的拍 —— Python 侧 `rr_ms = diff(peaks)` 天然只有 N−1 行、
/// 末拍无后继；Rust 的 `Beat` 末拍 `rr_ms = NaN`，这里统一过滤以保持口径一致。
pub(crate) fn events_columns(beats: &Beats, computed_at_ms: i64) -> Vec<Col> {
    let bs: Vec<&crate::types::Beat> = beats
        .beats
        .iter()
        .filter(|b| b.rr_ms.is_finite())
        .collect();
    let n = bs.len();
    vec![
        c_ts_utc_ns(
            "r_peak_ts",
            bs.iter().map(|b| Some(b.r_peak_ts_ms)).collect(),
        ),
        c_i32(
            "r_peak_index",
            bs.iter().map(|b| Some(b.peak_index as i32)).collect(),
        ),
        c_f32("r_peak_frac", bs.iter().map(|b| Some(b.peak_frac)).collect()),
        c_f32("rr_ms", bs.iter().map(|b| Some(b.rr_ms)).collect()),
        c_bool("is_nn", bs.iter().map(|b| Some(b.is_nn)).collect()),
        c_f32("quality", bs.iter().map(|b| Some(b.quality)).collect()),
        c_f32("morph_corr", bs.iter().map(|b| b.morph_corr).collect()),
        c_f32(
            "prominence_ratio",
            bs.iter().map(|b| b.prominence_ratio).collect(),
        ),
        c_f32("qrs_width_ms", bs.iter().map(|b| b.qrs_width_ms).collect()),
        c_str(
            "ectopic_class",
            bs.iter()
                .map(|b| b.ectopic_class.map(|c| c.as_str().to_string()))
                .collect(),
        ),
        c_str(
            "ectopic_rule",
            bs.iter()
                .map(|b| b.ectopic_rule.map(|s| s.to_string()))
                .collect(),
        ),
        c_bool(
            "artifact_suspect",
            bs.iter()
                .map(|b| b.artifact_evaluated.then_some(b.artifact_suspect))
                .collect(),
        ),
        c_bool(
            "ectopic_reliable",
            bs.iter().map(|b| b.ectopic_reliable).collect(),
        ),
        c_f32(
            "rr_ratio_local",
            bs.iter().map(|b| Some(b.rr_ratio_local)).collect(),
        ),
        c_bool(
            "missed_beat_suspect",
            bs.iter().map(|b| Some(b.missed_beat_suspect)).collect(),
        ),
        c_str(
            "formula_version",
            vec![Some(EVENTS_VERSION.to_string()); n],
        ),
        c_ts_naive_us("computed_at", vec![Some(computed_at_ms); n]),
    ]
}

// ---------------------------------------------------------------------------
// L2 四张表
// ---------------------------------------------------------------------------

/// `hr_1min` 的列（11 列）。
pub(crate) fn hr_1min_columns(rows: &[Hr1MinRow], computed_at_ms: i64) -> Vec<Col> {
    let n = rows.len();
    vec![
        c_ts_utc_us("ts", rows.iter().map(|r| Some(r.ts_ms)).collect()),
        c_i64("n_beats", rows.iter().map(|r| Some(r.n_beats)).collect()),
        c_f32("mean_hr", rows.iter().map(|r| Some(r.mean_hr)).collect()),
        c_f32("min_hr", rows.iter().map(|r| Some(r.min_hr)).collect()),
        c_f32("max_hr", rows.iter().map(|r| Some(r.max_hr)).collect()),
        c_f32(
            "mean_rr_ms",
            rows.iter().map(|r| Some(r.mean_rr_ms)).collect(),
        ),
        c_f64(
            "artifact_frac",
            rows.iter().map(|r| Some(r.artifact_frac)).collect(),
        ),
        c_f32("mean_sqi", rows.iter().map(|r| Some(r.mean_sqi)).collect()),
        c_f64(
            "hours_since_start",
            rows.iter().map(|r| Some(r.hours_since_start)).collect(),
        ),
        // 2026.11 追加（metrics rus1.1）：分钟级逐拍 HR 的 5%/95% 分位。
        // 追加在 `hours_since_start` 之后、版本列之前，旧对象只是"少这两列"。
        c_f32("hr_p05", rows.iter().map(|r| Some(r.hr_p05)).collect()),
        c_f32("hr_p95", rows.iter().map(|r| Some(r.hr_p95)).collect()),
        c_version("formula_version", n),
        c_ts_naive_us("computed_at", vec![Some(computed_at_ms); n]),
    ]
}

/// `hrv_5min` 的列（41 列）。
pub(crate) fn hrv_5min_columns(rows: &[Hrv5MinRow], computed_at_ms: i64) -> Vec<Col> {
    let n = rows.len();
    vec![
        c_ts_utc_ns("ts", rows.iter().map(|r| Some(r.ts_ms)).collect()),
        c_i64("n_beats", rows.iter().map(|r| Some(r.n_beats)).collect()),
        c_i64("n_nn", rows.iter().map(|r| Some(r.n_nn)).collect()),
        c_f64("mean_sqi", rows.iter().map(|r| Some(r.mean_sqi)).collect()),
        c_f64(
            "artifact_frac",
            rows.iter().map(|r| Some(r.artifact_frac)).collect(),
        ),
        c_f64("mean_hr", rows.iter().map(|r| r.mean_hr).collect()),
        c_f64("min_hr", rows.iter().map(|r| r.min_hr).collect()),
        c_f64("max_hr", rows.iter().map(|r| r.max_hr).collect()),
        c_f64("sdnn", rows.iter().map(|r| r.sdnn).collect()),
        c_f64("rmssd", rows.iter().map(|r| r.rmssd).collect()),
        c_f64("mean_nn", rows.iter().map(|r| r.mean_nn).collect()),
        c_f64("pnn50", rows.iter().map(|r| r.pnn50).collect()),
        c_f64("sd1", rows.iter().map(|r| r.sd1).collect()),
        c_f64("sd2", rows.iter().map(|r| r.sd2).collect()),
        c_f64("sd1_sd2", rows.iter().map(|r| r.sd1_sd2).collect()),
        c_f64(
            "poincare_ellipse_area",
            rows.iter().map(|r| r.poincare_ellipse_area).collect(),
        ),
        c_f64("dfa_a1", rows.iter().map(|r| r.dfa_a1).collect()),
        c_f64("dfa_a2", rows.iter().map(|r| r.dfa_a2).collect()),
        c_f64("dc_ms", rows.iter().map(|r| r.dc_ms).collect()),
        c_f64("ac_ms", rows.iter().map(|r| r.ac_ms).collect()),
        c_i64("prsa_n_anchor", rows.iter().map(|r| r.prsa_n_anchor).collect()),
        c_f64("tp_ms2", rows.iter().map(|r| r.tp_ms2).collect()),
        c_i32("ulf_ms2", rows.iter().map(|r| r.ulf_ms2).collect()),
        c_f64("vlf_ms2", rows.iter().map(|r| r.vlf_ms2).collect()),
        c_f64("lf_ms2", rows.iter().map(|r| r.lf_ms2).collect()),
        c_f64("hf_ms2", rows.iter().map(|r| r.hf_ms2).collect()),
        c_f64("lf_nu", rows.iter().map(|r| r.lf_nu).collect()),
        c_f64("hf_nu", rows.iter().map(|r| r.hf_nu).collect()),
        c_f64("lf_hf", rows.iter().map(|r| r.lf_hf).collect()),
        c_f64("f_slope", rows.iter().map(|r| r.f_slope).collect()),
        c_f64("sampen", rows.iter().map(|r| r.sampen).collect()),
        c_f64("pip", rows.iter().map(|r| r.pip).collect()),
        c_f64("ials", rows.iter().map(|r| r.ials).collect()),
        c_f64("pss", rows.iter().map(|r| r.pss).collect()),
        c_f64("pas", rows.iter().map(|r| r.pas).collect()),
        c_i64("dr2", rows.iter().map(|r| r.dr2).collect()),
        c_i64("dr4", rows.iter().map(|r| r.dr4).collect()),
        c_i64("dr8", rows.iter().map(|r| r.dr8).collect()),
        c_bool("usable", rows.iter().map(|r| Some(r.usable)).collect()),
        c_version("formula_version", n),
        c_ts_naive_us("computed_at", vec![Some(computed_at_ms); n]),
    ]
}

/// `hourly` 的列（46 列）。
pub(crate) fn hourly_columns(rows: &[HourlyRow], computed_at_ms: i64) -> Vec<Col> {
    let n = rows.len();
    vec![
        c_ts_utc_ns(
            "hour_ts",
            rows.iter().map(|r| Some(r.hour_ts_ms)).collect(),
        ),
        c_i64("n_beats", rows.iter().map(|r| Some(r.n_beats)).collect()),
        c_f64("mean_hr", rows.iter().map(|r| Some(r.mean_hr)).collect()),
        c_f64("min_hr", rows.iter().map(|r| Some(r.min_hr)).collect()),
        c_f64("max_hr", rows.iter().map(|r| Some(r.max_hr)).collect()),
        c_f64("mean_sqi", rows.iter().map(|r| Some(r.mean_sqi)).collect()),
        c_f64(
            "artifact_frac",
            rows.iter().map(|r| Some(r.artifact_frac)).collect(),
        ),
        c_f64("rsp_bpm", rows.iter().map(|r| r.rsp_bpm).collect()),
        c_f64("rsp_sd_bpm", rows.iter().map(|r| r.rsp_sd_bpm).collect()),
        c_f64("rsp_cycle_s", rows.iter().map(|r| r.rsp_cycle_s).collect()),
        c_i32("n_breath", rows.iter().map(|r| r.n_breath).collect()),
        c_f64("rsp_band_frac", rows.iter().map(|r| r.rsp_band_frac).collect()),
        c_f64("sdnn", rows.iter().map(|r| r.sdnn).collect()),
        c_f64("rmssd", rows.iter().map(|r| r.rmssd).collect()),
        c_f64("pnn50", rows.iter().map(|r| r.pnn50).collect()),
        c_f64("hti", rows.iter().map(|r| r.hti).collect()),
        c_f64("tinn", rows.iter().map(|r| r.tinn).collect()),
        c_f64(
            "tachycardia_burden_pct",
            rows.iter().map(|r| r.tachycardia_burden_pct).collect(),
        ),
        c_f64(
            "bradycardia_burden_pct",
            rows.iter().map(|r| r.bradycardia_burden_pct).collect(),
        ),
        c_f64(
            "ectopic_burden_pct",
            rows.iter().map(|r| r.ectopic_burden_pct).collect(),
        ),
        c_f64(
            "ectopic_per_hour",
            rows.iter().map(|r| r.ectopic_per_hour).collect(),
        ),
        c_i64(
            "rr_gt2s_count",
            rows.iter().map(|r| Some(r.rr_gt2s_count)).collect(),
        ),
        c_i64(
            "pause_count_gt2s",
            rows.iter().map(|r| Some(r.pause_count_gt2s)).collect(),
        ),
        c_i64(
            "pause_count_gt3s",
            rows.iter().map(|r| Some(r.pause_count_gt3s)).collect(),
        ),
        c_i64(
            "missed_beat_suspect_count",
            rows.iter().map(|r| Some(r.missed_beat_suspect_count)).collect(),
        ),
        c_i64("couplets", rows.iter().map(|r| Some(r.couplets)).collect()),
        c_i64("triplets", rows.iter().map(|r| Some(r.triplets)).collect()),
        c_i64("nsvt", rows.iter().map(|r| Some(r.nsvt)).collect()),
        c_i64(
            "bigeminy_runs",
            rows.iter().map(|r| Some(r.bigeminy_runs)).collect(),
        ),
        c_f64("pvc_burden_pct", rows.iter().map(|r| r.pvc_burden_pct).collect()),
        c_f64("pac_burden_pct", rows.iter().map(|r| r.pac_burden_pct).collect()),
        c_f64(
            "irregular_burden_pct",
            rows.iter().map(|r| r.irregular_burden_pct).collect(),
        ),
        c_i64(
            "irregular_window_count",
            rows.iter().map(|r| r.irregular_window_count).collect(),
        ),
        c_i64(
            "irregular_window_total",
            rows.iter().map(|r| r.irregular_window_total).collect(),
        ),
        c_i64(
            "ectopic_count",
            rows.iter().map(|r| Some(r.ectopic_count)).collect(),
        ),
        c_i64(
            "ectopic_reliable_count",
            rows.iter().map(|r| Some(r.ectopic_reliable_count)).collect(),
        ),
        c_i64(
            "pvc_like_count",
            rows.iter().map(|r| Some(r.pvc_like_count)).collect(),
        ),
        c_i64(
            "pac_like_count",
            rows.iter().map(|r| Some(r.pac_like_count)).collect(),
        ),
        c_i32("n_vpcs", rows.iter().map(|r| r.n_vpcs).collect()),
        c_i32("to_pct", rows.iter().map(|r| r.to_pct).collect()),
        c_i32(
            "ts_ms_per_beat",
            rows.iter().map(|r| r.ts_ms_per_beat).collect(),
        ),
        c_i32("tt", rows.iter().map(|r| r.tt).collect()),
        c_i32("hrt_class", rows.iter().map(|r| r.hrt_class).collect()),
        c_i32("hrt_usable", rows.iter().map(|r| r.hrt_usable).collect()),
        c_version("formula_version", n),
        c_ts_naive_us("computed_at", vec![Some(computed_at_ms); n]),
    ]
}

/// `record_summary` 的列（60 列）。
pub(crate) fn record_summary_columns(rows: &[RecordSummaryRow], computed_at_ms: i64) -> Vec<Col> {
    let n = rows.len();
    vec![
        c_ts_utc_ns("t0", rows.iter().map(|r| Some(r.t0_ms)).collect()),
        c_ts_utc_ns("t_end", rows.iter().map(|r| Some(r.t_end_ms)).collect()),
        c_f64(
            "duration_h",
            rows.iter().map(|r| Some(r.duration_h)).collect(),
        ),
        c_i64("n_beats", rows.iter().map(|r| Some(r.n_beats)).collect()),
        c_i64("n_nn", rows.iter().map(|r| Some(r.n_nn)).collect()),
        c_f64("nn_pct", rows.iter().map(|r| Some(r.nn_pct)).collect()),
        c_f64("mean_hr", rows.iter().map(|r| Some(r.mean_hr)).collect()),
        c_f64("min_hr", rows.iter().map(|r| Some(r.min_hr)).collect()),
        c_f64("max_hr", rows.iter().map(|r| Some(r.max_hr)).collect()),
        c_f64("mean_sqi", rows.iter().map(|r| Some(r.mean_sqi)).collect()),
        c_f64("sdnn_record", rows.iter().map(|r| r.sdnn_record).collect()),
        c_f64("rmssd_record", rows.iter().map(|r| r.rmssd_record).collect()),
        c_f64("pnn50_record", rows.iter().map(|r| r.pnn50_record).collect()),
        c_f64("hti_record", rows.iter().map(|r| r.hti_record).collect()),
        c_f64("sd1_record", rows.iter().map(|r| r.sd1_record).collect()),
        c_f64("sd2_record", rows.iter().map(|r| r.sd2_record).collect()),
        c_f64("sdann", rows.iter().map(|r| r.sdann).collect()),
        c_f64("sdnn_index", rows.iter().map(|r| r.sdnn_index).collect()),
        c_i64(
            "n_5min_segments",
            rows.iter().map(|r| r.n_5min_segments).collect(),
        ),
        c_f64("tp_ms2", rows.iter().map(|r| r.tp_ms2).collect()),
        c_f64("ulf_ms2", rows.iter().map(|r| r.ulf_ms2).collect()),
        c_f64("vlf_ms2", rows.iter().map(|r| r.vlf_ms2).collect()),
        c_f64("lf_ms2", rows.iter().map(|r| r.lf_ms2).collect()),
        c_f64("hf_ms2", rows.iter().map(|r| r.hf_ms2).collect()),
        c_f64("lf_nu", rows.iter().map(|r| r.lf_nu).collect()),
        c_f64("hf_nu", rows.iter().map(|r| r.hf_nu).collect()),
        c_f64("lf_hf", rows.iter().map(|r| r.lf_hf).collect()),
        c_f64("f_slope", rows.iter().map(|r| r.f_slope).collect()),
        c_f64("sampen", rows.iter().map(|r| r.sampen).collect()),
        c_f64("pip", rows.iter().map(|r| r.pip).collect()),
        c_f64("ials", rows.iter().map(|r| r.ials).collect()),
        c_f64("pss", rows.iter().map(|r| r.pss).collect()),
        c_f64("pas", rows.iter().map(|r| r.pas).collect()),
        c_i64("dr2", rows.iter().map(|r| r.dr2).collect()),
        c_i64("dr4", rows.iter().map(|r| r.dr4).collect()),
        c_i64("dr8", rows.iter().map(|r| r.dr8).collect()),
        c_i64("n_vpcs", rows.iter().map(|r| r.n_vpcs).collect()),
        c_f64("to_pct", rows.iter().map(|r| r.to_pct).collect()),
        c_f64(
            "ts_ms_per_beat",
            rows.iter().map(|r| r.ts_ms_per_beat).collect(),
        ),
        c_f64("tt", rows.iter().map(|r| r.tt).collect()),
        c_i64("hrt_class", rows.iter().map(|r| r.hrt_class).collect()),
        c_bool("hrt_usable", rows.iter().map(|r| r.hrt_usable).collect()),
        c_i64("couplets", rows.iter().map(|r| Some(r.couplets)).collect()),
        c_i64("triplets", rows.iter().map(|r| Some(r.triplets)).collect()),
        c_i64("nsvt", rows.iter().map(|r| Some(r.nsvt)).collect()),
        c_i64(
            "bigeminy_runs",
            rows.iter().map(|r| Some(r.bigeminy_runs)).collect(),
        ),
        c_f64("pvc_burden_pct", rows.iter().map(|r| r.pvc_burden_pct).collect()),
        c_f64("pac_burden_pct", rows.iter().map(|r| r.pac_burden_pct).collect()),
        c_f64(
            "irregular_burden_pct",
            rows.iter().map(|r| r.irregular_burden_pct).collect(),
        ),
        c_i64(
            "irregular_window_count",
            rows.iter().map(|r| r.irregular_window_count).collect(),
        ),
        c_i64(
            "irregular_window_total",
            rows.iter().map(|r| r.irregular_window_total).collect(),
        ),
        c_i64(
            "ectopic_count",
            rows.iter().map(|r| Some(r.ectopic_count)).collect(),
        ),
        c_f64(
            "ectopic_per_hour",
            rows.iter().map(|r| r.ectopic_per_hour).collect(),
        ),
        c_i64(
            "pvc_like_count",
            rows.iter().map(|r| Some(r.pvc_like_count)).collect(),
        ),
        c_i64(
            "pac_like_count",
            rows.iter().map(|r| Some(r.pac_like_count)).collect(),
        ),
        c_i64(
            "ectopic_reliable_count",
            rows.iter().map(|r| Some(r.ectopic_reliable_count)).collect(),
        ),
        c_f64(
            "usable_hours",
            rows.iter().map(|r| Some(r.usable_hours)).collect(),
        ),
        c_i64(
            "n_hrv_windows",
            rows.iter().map(|r| Some(r.n_hrv_windows)).collect(),
        ),
        c_version("formula_version", n),
        c_ts_naive_us("computed_at", vec![Some(computed_at_ms); n]),
    ]
}

// ---------------------------------------------------------------------------
// 组装
// ---------------------------------------------------------------------------

/// 当前 Unix 毫秒（原生用 `SystemTime`，wasm 用 `Date.now()`）。
fn now_unix_ms() -> i64 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_millis() as i64,
            Err(_) => 0,
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now() as i64
    }
}

fn single_table(
    cols: Vec<Col>,
    name: &str,
) -> Result<Vec<u8>, String> {
    write_columns(cols, level_for(name)).map_err(|e| format!("{name}: {e}"))
}

/// 产出一整套 parquet 字节（`computed_at` 取当前时间）。
pub fn build_bundle(rec: &Record, beats: &Beats) -> ParquetBundle {
    build_bundle_at(rec, beats, now_unix_ms())
}

/// 同 [`build_bundle`]，但 `computed_at` 由调用方指定（测试用，保证可复现）。
///
/// # Panics
///
/// 任何一张表序列化失败都会 panic。契约要求「一条记录 = 6 个对象」，
/// 静默少写一张表会让 wasm 侧上传一个**不完整**的记录（catalog 却已 commit），
/// 所以这里宁可当场炸掉也不降级。
///
/// # 并行（原生）／串行（wasm）
///
/// 6 张表**互相独立**（都只读 `rec` / `beats`），其中只有 4 张小表依赖
/// `metrics::compute()` 的结果。串行是 `metrics + 6 表`；拆成 3 条数据流后关键路径只剩 `signal`：
///
/// ```text
/// 线程 A: signal          ──► 关键路径
/// 线程 B: events
/// 线程 C: metrics → hr_1min/hrv_5min/hourly/record_summary
/// ```
///
/// 24 h 记录实测：串行 430 ms → 并行 252 ms。**产出字节与串行完全相同**（只是更快），
/// 因为每张表的编码逻辑、编码参数、row group 划分都没有变化。
///
/// wasm32（浏览器）是单线程，编译期直接走 [`build_bundle_sequential`]（不是运行时开关）。
/// 想做 A/B 对照就直接调那两个函数，产出与并行版逐字节相同。
pub fn build_bundle_at(rec: &Record, beats: &Beats, computed_at_ms: i64) -> ParquetBundle {
    #[cfg(not(target_arch = "wasm32"))]
    return build_bundle_parallel(rec, beats, computed_at_ms);

    #[cfg(target_arch = "wasm32")]
    return build_bundle_sequential(rec, beats, computed_at_ms);
}

/// 串行版（wasm 用；也用于和并行版做 A/B 对照，产出逐字节相同）。
pub fn build_bundle_sequential(rec: &Record, beats: &Beats, computed_at_ms: i64) -> ParquetBundle {
    let t = compute(beats);
    let mut bundle = ParquetBundle::default();
    // signal 走 ECGL0（不是 parquet），但仍然占 bundle 的一个槽位，键名仍是 "signal"
    for name in TABLES {
        let bytes = write_table_inner(name, rec, beats, &t, computed_at_ms)
            .unwrap_or_else(|e| panic!("表 {name} 序列化失败: {e}"));
        bundle.push(name, bytes);
    }
    bundle
}

#[cfg(not(target_arch = "wasm32"))]
fn build_bundle_parallel(rec: &Record, beats: &Beats, computed_at_ms: i64) -> ParquetBundle {
    // 6 个产物互相独立，只有 4 张小表依赖 metrics；拆 3 条流后关键路径只剩 signal。
    // 各线程只读 rec/beats，产出各自持有，无共享可变状态。
    let (signal, events, small) = std::thread::scope(|s| {
        let h_sig = s.spawn(|| write_signal_l0(rec, beats));
        let h_ev = s.spawn(|| single_table(events_columns(beats, computed_at_ms), "events"));
        let h_small = s.spawn(|| {
            let t = compute(beats);
            let mut out: Vec<(&'static str, Result<Vec<u8>, String>)> = Vec::with_capacity(4);
            for name in ["hr_1min", "hrv_5min", "hourly", "record_summary"] {
                out.push((name, write_table_inner(name, rec, beats, &t, computed_at_ms)));
            }
            out
        });
        (
            h_sig.join().expect("signal 线程 panic"),
            h_ev.join().expect("events 线程 panic"),
            h_small.join().expect("metrics 线程 panic"),
        )
    });

    let mut bundle = ParquetBundle::default();
    bundle.push(
        "signal",
        signal.unwrap_or_else(|e| panic!("表 signal 序列化失败: {e}")),
    );
    bundle.push(
        "events",
        events.unwrap_or_else(|e| panic!("表 events 序列化失败: {e}")),
    );
    for (name, r) in small {
        bundle.push(
            name,
            r.unwrap_or_else(|e| panic!("表 {name} 序列化失败: {e}")),
        );
    }
    bundle
}

/// 单表序列化到字节（生产路径走 [`build_bundle_at`]，**一次**算指标再写 6 个产物）。

/// 写跨记录按日合并的 `events` Parquet（显式附带 `record_id` 列，供 compaction/backfill 使用）。
pub fn write_events_with_rid(
    items: &[(&str, &crate::types::Beat)],
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let mut rids: Vec<Option<String>> = Vec::with_capacity(items.len());
    let mut filtered: Vec<&crate::types::Beat> = Vec::with_capacity(items.len());
    for &(rid, b) in items {
        if b.rr_ms.is_finite() {
            rids.push(Some(rid.to_string()));
            filtered.push(b);
        }
    }
    let beats_owned = Beats {
        beats: filtered.into_iter().cloned().collect(),
    };
    let mut cols = events_columns(&beats_owned, computed_at_ms);
    cols.push(c_str("record_id", rids));
    single_table(cols, "events")
}

/// 写跨记录按月合并的 `hr_1min` Parquet（显式附带 `record_id` 列）。
pub fn write_hr_1min_with_rid(
    items: &[(&str, &Hr1MinRow)],
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let rids: Vec<Option<String>> = items.iter().map(|(r, _)| Some((*r).to_string())).collect();
    let rows: Vec<Hr1MinRow> = items.iter().map(|(_, row)| (*row).clone()).collect();
    let mut cols = hr_1min_columns(&rows, computed_at_ms);
    cols.push(c_str("record_id", rids));
    single_table(cols, "hr_1min")
}

/// 写跨记录按月合并的 `hrv_5min` Parquet（显式附带 `record_id` 列）。
pub fn write_hrv_5min_with_rid(
    items: &[(&str, &Hrv5MinRow)],
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let rids: Vec<Option<String>> = items.iter().map(|(r, _)| Some((*r).to_string())).collect();
    let rows: Vec<Hrv5MinRow> = items.iter().map(|(_, row)| (*row).clone()).collect();
    let mut cols = hrv_5min_columns(&rows, computed_at_ms);
    cols.push(c_str("record_id", rids));
    single_table(cols, "hrv_5min")
}

/// 写跨记录按月合并的 `hourly` Parquet（显式附带 `record_id` 列）。
pub fn write_hourly_with_rid(
    items: &[(&str, &HourlyRow)],
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let rids: Vec<Option<String>> = items.iter().map(|(r, _)| Some((*r).to_string())).collect();
    let rows: Vec<HourlyRow> = items.iter().map(|(_, row)| (*row).clone()).collect();
    let mut cols = hourly_columns(&rows, computed_at_ms);
    cols.push(c_str("record_id", rids));
    single_table(cols, "hourly")
}
///
/// 接受已经算好的 `MetricsTables`，所以可以逐表计时而不重复计算指标。
///
/// `"signal"` 返回的是 **ECGL0 码流**，不是 parquet —— 名字保留是为了让
/// bundle / R2 键 / wasm map 三处的表名保持一致（键名不等于容器格式）。
pub fn write_table_inner(
    name: &str,
    rec: &Record,
    beats: &Beats,
    t: &MetricsTables,
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    match name {
        "signal" => write_signal_l0(rec, beats),
        "events" => single_table(events_columns(beats, computed_at_ms), name),
        "hr_1min" => single_table(
            hr_1min_columns(&t.hr_1min, computed_at_ms),
            name,
        ),
        "hrv_5min" => single_table(
            hrv_5min_columns(&t.hrv_5min, computed_at_ms),
            name,
        ),
        "hourly" => single_table(hourly_columns(&t.hourly, computed_at_ms), name),
        "record_summary" => single_table(
            record_summary_columns(&t.record_summary, computed_at_ms),
            name,
        ),
        other => Err(format!("未知表名: {other}")),
    }
}

/// 单表序列化（`ecg-cli` 与单测用）。
///
/// ⚠️ 每次调用都会**重新计算全部 4 张指标表**（`compute(beats)` 约 210 ms）。
/// 只适合"就要一张表"的场合；**不要**在循环里用它逐表计时 —— 那会把指标计算
/// 重复计进每一张表（`bench_stages` 第一版就这么写过，把 parquet 占比算高了一倍）。
/// 要逐表测就用 [`build_bundle_at`] 或直接用 [`write_table_inner`] 配一次 `compute`。
pub fn write_table(name: &str, rec: &Record, beats: &Beats) -> Result<Vec<u8>, String> {
    write_table_at(name, rec, beats, now_unix_ms())
}

/// 同 [`write_table`]，但指定 `computed_at`。
pub fn write_table_at(
    name: &str,
    rec: &Record,
    beats: &Beats,
    computed_at_ms: i64,
) -> Result<Vec<u8>, String> {
    let t = compute(beats);
    write_table_inner(name, rec, beats, &t, computed_at_ms)
}

// ---------------------------------------------------------------------------
// 单测：schema 与编码契约（完整 DuckDB 对账见 tests/）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use parquet::file::reader::{FileReader, SerializedFileReader};

    fn spec(cols: &[Col]) -> Vec<(String, parquet::basic::Type)> {
        cols.iter()
            .map(|c| (c.name.to_string(), c.kind.physical()))
            .collect()
    }

    #[test]
    fn column_names_and_order_match_contract() {
        let t = crate::metrics::MetricsTables::default();
        let hr = hr_1min_columns(&t.hr_1min, 0);
        assert_eq!(
            hr.iter().map(|c| c.name).collect::<Vec<_>>(),
            vec![
                "ts",
                "n_beats",
                "mean_hr",
                "min_hr",
                "max_hr",
                "mean_rr_ms",
                "artifact_frac",
                "mean_sqi",
                "hours_since_start",
                "hr_p05",
                "hr_p95",
                "formula_version",
                "computed_at"
            ]
        );
        let hrv = hrv_5min_columns(&t.hrv_5min, 0);
        assert_eq!(hrv.len(), 41);
        assert_eq!(hrv[0].name, "ts");
        assert_eq!(hrv[40].name, "computed_at");
        let hourly = hourly_columns(&t.hourly, 0);
        assert_eq!(hourly.len(), 46);
        assert_eq!(hourly[0].name, "hour_ts");
        assert_eq!(hourly[45].name, "computed_at");
        let summary = record_summary_columns(&t.record_summary, 0);
        assert_eq!(summary.len(), 60);
        assert_eq!(summary[0].name, "t0");
        assert_eq!(summary[59].name, "computed_at");
        let events = events_columns(&Beats::default(), 0);
        assert_eq!(events.len(), 17);
        assert_eq!(events[0].name, "r_peak_ts");
        assert_eq!(events[16].name, "computed_at");
        // 物理类型抽查：adc 是 INT32（+Integer(16)），时间戳是 INT64
        let sig_cols = vec![
            c_ts_utc_ms("ts", vec![]),
            c_smallint("adc", vec![]),
            c_bool("valid", vec![]),
        ];
        let sp = spec(&sig_cols);
        assert_eq!(sp[0].1, parquet::basic::Type::INT64);
        assert_eq!(sp[1].1, parquet::basic::Type::INT32);
        assert_eq!(sp[2].1, parquet::basic::Type::BOOLEAN);
    }

    #[test]
    fn empty_table_is_readable_with_schema() {
        let bytes = write_columns(
            vec![
                c_i64("a", vec![]),
                c_f64("b", vec![]),
                Col::nulls("c", Kind::Utf8, 0),
            ],
            ZSTD_LEVEL,
        )
        .unwrap();
        let dir = std::env::temp_dir().join("ecg-core-parquet-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("empty.parquet");
        std::fs::write(&path, &bytes).unwrap();
        let reader = SerializedFileReader::new(std::fs::File::open(&path).unwrap()).unwrap();
        let md = reader.metadata();
        assert_eq!(md.file_metadata().schema_descr().num_columns(), 3);
        assert_eq!(md.file_metadata().num_rows(), 0);
    }

    /// 对抗性测试：**并行版 `build_bundle_at` 必须与串行版逐字节相同**。
    ///
    /// 这是"6 张表分 3 条流并行"的正确性底线：并行只允许改变耗时，不允许改变产出。
    /// 连跑多轮是为了把可能的竞态/顺序抖动暴露出来（虽然各线程只读 `rec`/`beats`、
    /// 产出各自持有，理论上没有共享可变状态）。
    #[test]
    fn parallel_bundle_is_byte_identical_to_sequential() {
        // 合成一条 2 万点的记录：每 100 点一个 3 点宽的尖峰，保证能检出 R 峰，
        // 从而 6 张表都非空（空表也能比字节，但非空才真正压测到列编码）。
        let n = 20_000usize;
        let mut adc = Vec::with_capacity(n);
        for i in 0..n {
            adc.push(if i % 100 < 3 { 1800i16 } else { 0i16 });
        }
        let rec = Record {
            meta: crate::types::RecordMeta::new("R20261027223833"),
            adc,
        };
        let mv = rec.to_mv();
        let peaks = crate::rpeak::detect_rpeaks(&mv, rec.meta.fs);
        let beats = crate::rr::build_beats(&rec.meta, &peaks);
        assert!(!beats.is_empty(), "合成信号应当检出 R 峰（否则测不到 events 表）");

        let ts = 1_700_000_000_000i64;
        let seq = build_bundle_sequential(&rec, &beats, ts);
        assert_eq!(seq.tables.len(), TABLES.len());

        for round in 0..5 {
            let par = build_bundle_at(&rec, &beats, ts);
            assert_eq!(par.tables.len(), seq.tables.len(), "round {round}: 表数量不一致");
            for ((n1, b1), (n2, b2)) in par.tables.iter().zip(seq.tables.iter()) {
                assert_eq!(n1, n2, "round {round}: 表顺序不一致");
                assert_eq!(
                    b1.len(),
                    b2.len(),
                    "round {round}: 表 {n1} 长度不一致（并行版 {} vs 串行版 {}）",
                    b1.len(),
                    b2.len()
                );
                assert!(b1 == b2, "round {round}: 表 {n1} 字节不一致");
            }
        }
    }
}


