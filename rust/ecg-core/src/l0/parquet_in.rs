//! 从 parquet 真值读 `adc` / `valid` / `ts` / `r_peak_index` —— **只服务 CLI 与测试的真数据
//! 入口**，不参与 `.ecgl0` 码流。
//!
//! 为什么需要它：ECGL0 的验收要在 `data/signal/record_id=*/part-00000.parquet` 上跑
//! （本机没有原始 `.dat`），而 `adc` 列就是 `.dat` 解码后的真值。用 `parquet` 的
//! **低层列读取器**（不依赖 arrow），按 row group 流式读，10⁷ 行也不物化整表。
//!
//! 注意：Python 写出的这些列是 **optional**（`max_def_level = 1`），所以读取时必须传
//! definition levels，否则 parquet crate 会报 `must specify definition levels`。
//! 本模块统一处理，并在遇到 `null` 时明确报错（ECG 波形不应有 null）。
//!
//! 只在原生目标编译：wasm 侧不需要读 parquet（浏览器直接用 `decodeDat` 出来的
//! `Int16Array`）。

use std::fs::File;
use std::path::Path;

use parquet::basic::Type as PhysicalType;
use parquet::column::reader::get_typed_column_reader;
use parquet::data_type::{BoolType, DataType, Int32Type, Int64Type};
use parquet::file::reader::{FileReader, RowGroupReader, SerializedFileReader};

/// 每次 `read_records` 的行数（批量大一点，摊薄 per-page 开销）。
const BATCH: usize = 65_536;

/// 一条记录的三列真值。
pub struct ParquetSignal {
    /// 波形（`i16`，含 `32767` padding）。
    pub adc: Vec<i16>,
    /// 1 = 有效；与 `adc != 32767` 在 14 条真实记录上完全等价。
    pub valid: Vec<u8>,
    /// 时间戳（Unix ms）。
    pub ts: Vec<i64>,
}

impl ParquetSignal {
    pub fn len(&self) -> usize {
        self.adc.len()
    }

    pub fn is_empty(&self) -> bool {
        self.adc.is_empty()
    }
}

/// 一个 row group 里某一列的全部非空值。
///
/// `max_def` 是该列的 `max_def_level`：optional 列为 1。出现低于它的 definition level
/// 说明有 null —— 波形/时间戳列不应有 null，直接报错而不是静默丢行。
fn read_column<T: DataType>(
    group: &dyn RowGroupReader,
    idx: usize,
    max_def: i16,
) -> Result<Vec<T::T>, String> {
    let col = group
        .get_column_reader(idx)
        .map_err(|e| format!("取列 {idx} 读取器: {e}"))?;
    let mut typed = get_typed_column_reader::<T>(col);
    let mut out: Vec<T::T> = Vec::new();
    let mut vals: Vec<T::T> = Vec::with_capacity(BATCH);
    let mut defs: Vec<i16> = Vec::with_capacity(BATCH);
    loop {
        vals.clear();
        defs.clear();
        let (recs, _levels, _values) = typed
            .read_records(BATCH, Some(&mut defs), None, &mut vals)
            .map_err(|e| format!("读列 {idx}: {e}"))?;
        if recs == 0 {
            break;
        }
        if defs.iter().any(|&d| d < max_def) {
            return Err(format!("列 {idx} 含 null（ECG 列不应有 null）"));
        }
        out.append(&mut vals);
    }
    Ok(out)
}

/// 打开 parquet，并缓存"列名 → (叶子序号, 物理类型, max_def_level)"。
struct Tables {
    reader: SerializedFileReader<File>,
    cols: Vec<(String, usize, PhysicalType, i16)>,
}

fn open(path: &Path) -> Result<Tables, String> {
    let file = File::open(path).map_err(|e| format!("打开 {}: {e}", path.display()))?;
    let reader = SerializedFileReader::new(file).map_err(|e| format!("解析 parquet: {e}"))?;
    let schema = reader.metadata().file_metadata().schema_descr().clone();
    let cols = schema
        .columns()
        .iter()
        .enumerate()
        .map(|(i, c)| {
            (
                c.name().to_string(),
                i,
                c.physical_type(),
                c.max_def_level(),
            )
        })
        .collect();
    Ok(Tables { reader, cols })
}

impl Tables {
    fn find(&self, name: &str) -> Result<(usize, PhysicalType, i16), String> {
        self.cols
            .iter()
            .find(|(n, _, _, _)| n == name)
            .map(|(_, i, t, d)| (*i, *t, *d))
            .ok_or_else(|| format!("缺少列 {name}"))
    }

    fn expect_type(&self, name: &str, want: PhysicalType) -> Result<(usize, i16), String> {
        let (i, t, d) = self.find(name)?;
        if t != want {
            return Err(format!("{name} 列物理类型应为 {want:?}，实际 {t:?}"));
        }
        Ok((i, d))
    }

    /// 读一列（自动按 row group 分页）。
    fn column<T: DataType>(&self, idx: usize, max_def: i16) -> Result<Vec<T::T>, String> {
        let mut out: Vec<T::T> = Vec::new();
        for rg in 0..self.reader.num_row_groups() {
            let group = self
                .reader
                .get_row_group(rg)
                .map_err(|e| format!("row group {rg}: {e}"))?;
            let mut part = read_column::<T>(group.as_ref(), idx, max_def)?;
            out.append(&mut part);
        }
        Ok(out)
    }
}

/// 读 `part-00000.parquet` 的 `adc`/`valid`/`ts` 三列。
///
/// 返回 `Err(String)`（CLI 只做展示，不需要强类型错误）。列缺失/类型不符/null 都明确报错。
pub fn read_parquet_adc(path: &Path) -> Result<ParquetSignal, String> {
    let t = open(path)?;
    let (i_adc, d_adc) = t.expect_type("adc", PhysicalType::INT32)?;
    let (i_valid, d_valid) = t.expect_type("valid", PhysicalType::BOOLEAN)?;
    let (i_ts, d_ts) = t.expect_type("ts", PhysicalType::INT64)?;

    let adc32: Vec<i32> = t.column::<Int32Type>(i_adc, d_adc)?;
    let valid_b: Vec<bool> = t.column::<BoolType>(i_valid, d_valid)?;
    let ts: Vec<i64> = t.column::<Int64Type>(i_ts, d_ts)?;

    let mut adc: Vec<i16> = Vec::with_capacity(adc32.len());
    for (k, v) in adc32.iter().enumerate() {
        if *v < i16::MIN as i32 || *v > i16::MAX as i32 {
            return Err(format!("adc 第 {k} 点超出 i16: {v}"));
        }
        adc.push(*v as i16);
    }
    let valid: Vec<u8> = valid_b.iter().map(|&b| b as u8).collect();

    if adc.len() != valid.len() || adc.len() != ts.len() {
        return Err(format!(
            "三列行数不一致: adc={} valid={} ts={}",
            adc.len(),
            valid.len(),
            ts.len()
        ));
    }
    Ok(ParquetSignal { adc, valid, ts })
}

/// 读 `data/events/record_id=*/part-00000.parquet` 的 `r_peak_index`（R 峰锚点）。
///
/// 用于 `l0-encode` 的 `anchors` 入参：与 `research/l0-lab 分支的 recon*.py` 同口径（Python 侧
/// R 峰检测结果），保证体积可对比。物理类型 INT32/INT64 都接受。
pub fn read_parquet_peak_index(path: &Path) -> Result<Vec<u32>, String> {
    let t = open(path)?;
    let (idx, ptype, max_def) = t.find("r_peak_index")?;
    let mut out: Vec<u32> = Vec::new();
    match ptype {
        PhysicalType::INT32 => {
            let v: Vec<i32> = t.column::<Int32Type>(idx, max_def)?;
            out.extend(v.iter().map(|&x| x.max(0) as u32));
        }
        PhysicalType::INT64 => {
            let v: Vec<i64> = t.column::<Int64Type>(idx, max_def)?;
            out.extend(v.iter().map(|&x| x.max(0) as u32));
        }
        other => return Err(format!("r_peak_index 物理类型不支持: {other:?}")),
    }
    out.sort_unstable();
    out.dedup();
    Ok(out)
}
