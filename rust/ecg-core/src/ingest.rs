//! 共享 ingest 流水线：`.dat` → 6 个 R2 对象 + catalog `record` 摘要。
//!
//! **这是唯一实现**，三个宿主都走这里：
//!
//! | 宿主 | 入口 | 用途 |
//! |---|---|---|
//! | 浏览器 wasm | [`summary_json`]（`wasm.rs::summaryJson` 调它） | 入库页产出 record 摘要 |
//! | 原生 `ecg-cli` | [`ingest_dat_at_run`] | 回刷 / 对账（需要分阶段耗时与计数） |
//! | iOS `ecg-ingest-ffi` | [`ingest_dat_at_run`] + [`IngestRun::manifest`] | 端上解码后上传 |
//!
//! 与 `ecg-cli::run()` 的旧内联流水线**逐阶段等价**：
//! `decode_dat → to_mv → detect_rpeaks → build_beats → build_bundle`，
//! 产物顺序 == `parquet_out::build_bundle().tables` 的顺序（= 网页 `Map` 迭代顺序
//! = `[signal, events, hr_1min, hrv_5min, hourly, record_summary]`）。
//!
//! ## `computed_at` 的可复现性（#40 门禁）
//!
//! `parquet` 的 `computed_at` 列取系统时钟（`build_bundle()`），所以同一输入两次
//! 运行的 5 个 parquet **不可能**逐字节相等。为了能做「重构前后逐字节相等」的
//! 硬门禁，本模块额外提供 [`ingest_dat_at`] 等带 `Option<i64>` 的入口，并统一从
//! 环境变量 `ECG_COMPUTED_AT_MS` 取 pin（[`computed_at_from_env`]）：
//!
//! * 不设置：`computed_at = now()`（线上行为，不变）；
//! * 设置且能解析为 `i64`：全部产物钉死在该毫秒上 → 逐字节可复现；
//! * pin **只**影响 parquet 的 `computed_at` 列，不改列/数值/顺序。
//!
//! `ecg-cli` 与 `ecg-ingest-ffi` 都调用 [`computed_at_from_env`]，保证两端 pin 语义一致。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use crate::types::{r2_key, Beats, Record};

/// `computed_at` 的测试钩子环境变量（`ecg-cli` / `ecg-ingest-ffi` 共用）。
pub const COMPUTED_AT_ENV: &str = "ECG_COMPUTED_AT_MS";

/// 端上 ingest 的默认生产者标记（网页 wasm 用 `web-wasm`、CLI 用 `file`）。
pub const DEFAULT_SOURCE: &str = "ios-ingest";

// ---------------------------------------------------------------------------
// 数据结构（契约 §1）
// ---------------------------------------------------------------------------

/// 一个待上传/待落盘的 R2 对象。
#[derive(Clone, Debug)]
pub struct Artifact {
    /// `signal` / `events` / `hr_1min` / `hrv_5min` / `hourly` / `record_summary`
    pub table: String,
    /// `signal` / `events` / `metrics`（由 table 推导）
    pub layer: String,
    /// metrics 子表名；signal/events 为 `None`（对应 upload.ts 的 `null`）
    pub tbl: Option<String>,
    /// `r2_key(table, rid)`
    pub key: String,
    /// 产物字节（signal 是 ECGL0，其余是 parquet）
    pub bytes: Vec<u8>,
}

/// ingest 的全部内存产物。
#[derive(Clone, Debug)]
pub struct Ingested {
    pub rid: String,
    /// == wasm `summaryJson()` 的输出（逐字节一致），可直接作为 commit 的 `record`
    pub record_json: String,
    /// 顺序 == `build_bundle().tables` 的顺序
    pub artifacts: Vec<Artifact>,
}

/// 计数摘要（`ecg-cli` 报告与 manifest 的 `rows` 用）。
#[derive(Clone, Copy, Debug, Default)]
pub struct IngestStats {
    pub n_samples: usize,
    pub n_valid: usize,
    pub n_peaks: usize,
    pub n_beats: usize,
    /// 有效 RR 数（末拍 `rr_ms = NaN` 不算）——manifest 里 events 的 `rows`
    pub n_rr: usize,
}

/// 分阶段耗时（`ecg-cli` 的旧报告格式靠它保持不变）。
#[derive(Clone, Copy, Debug)]
pub struct StageTiming {
    /// 与 `ecg-cli` 报告里的阶段名**逐字相同**
    pub stage: &'static str,
    pub ms: f64,
}

/// 一次 ingest 的完整结果：契约要求的 [`Ingested`] + CLI 需要的计时/计数。
#[derive(Clone, Debug)]
pub struct IngestRun {
    pub ingested: Ingested,
    pub stats: IngestStats,
    pub timings: Vec<StageTiming>,
    /// record 摘要里的 `t0`（ISO-8601 UTC，`YYYY-MM-DDTHH:MM:SS.mmmZ`）
    pub t0_iso: String,
    /// 最后一个样本的时间（与 `summary_json` 的 `t_end` 完全同一算法）
    pub t_end_iso: String,
}

/// manifest 里的一个产物条目（不含字节，含 sha256/行数/版本）。
#[derive(Clone, Debug)]
pub struct ArtifactFile {
    pub table: String,
    pub layer: String,
    pub tbl: Option<String>,
    pub key: String,
    /// 产物字节数（= 实际落盘长度）
    pub len: u64,
    /// 小写十六进制 SHA-256（= 产物的 `ETag` 对账口径）
    pub sha256: String,
    /// signal → `n_samples`；events → `n_rr`；metrics → `None`
    pub rows: Option<u64>,
    pub t0: Option<String>,
    pub t_end: Option<String>,
    /// signal → `SIGNAL_VERSION`；events → `EVENTS_VERSION`；metrics → `METRICS_VERSION`
    pub version: Option<String>,
}

/// `ingest_dat_to_dir` 的返回值 = iOS 上传器的唯一输入（FFI 再序列化成 §3 的 JSON）。
#[derive(Clone, Debug)]
pub struct IngestManifest {
    pub rid: String,
    pub record_json: String,
    pub artifacts: Vec<ArtifactFile>,
    pub total_bytes: u64,
}

/// 落盘结果（`ecg-cli` 报告逐行打印用）。
#[derive(Clone, Debug)]
pub struct WrittenFile {
    pub table: String,
    pub key: String,
    pub bytes: usize,
    pub path: PathBuf,
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/// `ECG_COMPUTED_AT_MS` → `Some(ms)`；未设置/解析失败 → `None`（= 用系统时钟）。
///
/// 三个宿主共用同一个解析逻辑，避免 CLI 与 FFI 对 pin 的理解分叉。
/// wasm32 没有环境变量（也不该被 pin 影响），恒为 `None`。
pub fn computed_at_from_env() -> Option<i64> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::env::var(COMPUTED_AT_ENV)
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
    }
    #[cfg(target_arch = "wasm32")]
    {
        None
    }
}

/// `.dat` → [`Ingested`]（`computed_at` 按 [`computed_at_from_env`]）。
pub fn ingest_dat(dat: &[u8], rid: &str) -> Result<Ingested, String> {
    ingest_dat_at(dat, rid, computed_at_from_env())
}

/// 同 [`ingest_dat`]，但显式指定 `computed_at`（`None` = 系统时钟）。
pub fn ingest_dat_at(dat: &[u8], rid: &str, computed_at_ms: Option<i64>) -> Result<Ingested, String> {
    ingest_dat_at_run(dat, rid, computed_at_ms, DEFAULT_SOURCE).map(|r| r.ingested)
}

/// `.dat` → 6 个对象 + `record.json` 落盘到 `out_dir`（路径 = `out_dir.join(r2_key)`）。
pub fn ingest_dat_to_dir(dat: &[u8], rid: &str, out_dir: &Path) -> Result<IngestManifest, String> {
    ingest_dat_to_dir_at(dat, rid, out_dir, computed_at_from_env())
}

/// 同 [`ingest_dat_to_dir`]，但显式指定 `computed_at`。
pub fn ingest_dat_to_dir_at(
    dat: &[u8],
    rid: &str,
    out_dir: &Path,
    computed_at_ms: Option<i64>,
) -> Result<IngestManifest, String> {
    let run = ingest_dat_at_run(dat, rid, computed_at_ms, DEFAULT_SOURCE)?;
    let manifest = run.manifest();
    run.write_to_dir(out_dir)?;
    Ok(manifest)
}

/// 完整流水线（带分阶段计时与计数）。**唯一实现**，上面所有入口都汇聚到这里。
pub fn ingest_dat_at_run(
    dat: &[u8],
    rid: &str,
    computed_at_ms: Option<i64>,
    source: &str,
) -> Result<IngestRun, String> {
    let t = Instant::now();
    let rec = crate::decode::decode_dat(dat, rid)?;
    let decode_ms = ms_since(t);
    let mut run = ingest_record_at_run(rec, computed_at_ms, source, "decode (dat→adc)")?;
    // 阶段顺序与旧实现逐字一致：decode 永远排第一
    run.timings[0].ms = decode_ms;
    Ok(run)
}

/// 已经解出 ADC 的记录（原生 `.dat` / 云端 ECGL0 / 其它宿主）→ 同一条流水线。
///
/// `decode_stage` 只影响报告里的第一段耗时**名字**（`.dat` 用 `decode (dat→adc)`，
/// ECGL0 回刷用 `decode (ecgl0→adc)`），数值由调用方填。
pub fn ingest_record_at_run(
    rec: Record,
    computed_at_ms: Option<i64>,
    source: &str,
    decode_stage: &'static str,
) -> Result<IngestRun, String> {
    let mut timings = Vec::with_capacity(6);
    timings.push(StageTiming { stage: decode_stage, ms: 0.0 });
    let rid = rec.meta.rid.clone();

    let t = Instant::now();
    let mv = rec.to_mv();
    timings.push(StageTiming { stage: "adc→mV", ms: ms_since(t) });

    let t = Instant::now();
    let peaks = crate::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    timings.push(StageTiming { stage: "R 峰检测", ms: ms_since(t) });

    let t = Instant::now();
    let mut beats = crate::rr::build_beats(&rec.meta, &peaks);
    timings.push(StageTiming { stage: "RR / 质量标记", ms: ms_since(t) });

    let t = Instant::now();
    crate::ectopy::annotate_ectopy(&mv, rec.meta.fs, &mut beats);
    timings.push(StageTiming { stage: "早搏分类 (PVC/PAC)", ms: ms_since(t) });

    let t = Instant::now();
    let bundle = match computed_at_ms {
        Some(at) => crate::parquet_out::build_bundle_at(&rec, &beats, at),
        None => crate::parquet_out::build_bundle(&rec, &beats),
    };
    timings.push(StageTiming { stage: "指标 + parquet 编码", ms: ms_since(t) });

    let record_json = summary_json_with_source(&rec, &beats, source);
    let artifacts = bundle
        .tables
        .into_iter()
        .map(|(table, bytes)| Artifact {
            layer: layer_of(&table).to_string(),
            tbl: tbl_of(&table),
            key: r2_key(&table, &rid),
            table,
            bytes,
        })
        .collect();

    let stats = IngestStats {
        n_samples: rec.len(),
        n_valid: rec.n_valid(),
        n_peaks: peaks.len(),
        n_beats: beats.len(),
        n_rr: beats.beats.iter().filter(|b| b.rr_ms.is_finite()).count(),
    };

    // t0/t_end 用与 summary_json 完全相同的算法，保证 manifest 与 record 摘要不打架
    let t0_iso = crate::types::unix_ms_to_iso8601(rec.meta.t0_unix_ms);
    let t_end_iso = crate::types::unix_ms_to_iso8601(rec.meta.sample_ts_ms(rec.len().saturating_sub(1)));

    Ok(IngestRun {
        ingested: Ingested {
            rid: rid.clone(),
            record_json,
            artifacts,
        },
        stats,
        timings,
        t0_iso,
        t_end_iso,
    })
}

// ---------------------------------------------------------------------------
// 落盘 / manifest
// ---------------------------------------------------------------------------

impl Ingested {
    /// 按 R2 键布局落盘：`out_dir.join(key)`（父目录自动创建，原子替换）。
    ///
    /// 安全：落盘前再校验一次 rid（`^R\d{14}$`）。FFI 入口已经校验，这里是
    /// **defense-in-depth**：任何未来的原生/CLI 入口直接把 rid 传进来也不会因
    /// `rid` 含 `..` 把产物写到 `out_dir` 之外（M0 审查 P2-1）。
    pub fn write_to_dir(&self, out_dir: &Path) -> Result<Vec<WrittenFile>, String> {
        if !is_valid_rid(&self.rid) {
            return Err(format!("非法 rid（拒绝落盘）: {:?}", self.rid));
        }
        let mut written = Vec::with_capacity(self.artifacts.len());
        for a in &self.artifacts {
            let path = out_dir.join(&a.key);
            write_file_atomic(&path, &a.bytes)?;
            written.push(WrittenFile {
                table: a.table.clone(),
                key: a.key.clone(),
                bytes: a.bytes.len(),
                path,
            });
        }
        Ok(written)
    }
}

/// `R` + 14 位数字（与网页入库页 `RID_RE` 同义；额外拒绝长度/字符不符）。
fn is_valid_rid(rid: &str) -> bool {
    let b = rid.as_bytes();
    b.len() == 15 && b[0] == b'R' && b[1..].iter().all(u8::is_ascii_digit)
}

impl IngestRun {
    /// 生成 manifest（字段规则与 `cf/web/src/upload.ts::fileEntry` 逐字段对齐）。
    ///
    /// 注意 `tbl` 的语义：metrics 才带子表名，signal/events 必须 `None`（→ JSON `null`），
    /// 否则 Worker 的 commit 校验会 400。
    pub fn manifest(&self) -> IngestManifest {
        let mut artifacts = Vec::with_capacity(self.ingested.artifacts.len());
        for a in &self.ingested.artifacts {
            let version = match a.table.as_str() {
                "signal" => crate::SIGNAL_VERSION,
                "events" => crate::EVENTS_VERSION,
                _ => crate::METRICS_VERSION,
            };
            // upload.ts: `Number(meta[...] ?? 0) || null` → 0 也当 null
            let rows = match a.table.as_str() {
                "signal" => nonzero_u64(self.stats.n_samples),
                "events" => nonzero_u64(self.stats.n_rr),
                _ => None,
            };
            artifacts.push(ArtifactFile {
                table: a.table.clone(),
                layer: a.layer.clone(),
                tbl: a.tbl.clone(),
                key: a.key.clone(),
                len: a.bytes.len() as u64,
                sha256: crate::sha256::hex_digest(&a.bytes),
                rows,
                t0: Some(self.t0_iso.clone()),
                t_end: Some(self.t_end_iso.clone()),
                version: Some(version.to_string()),
            });
        }
        let total_bytes = artifacts.iter().map(|a| a.len).sum();
        IngestManifest {
            rid: self.ingested.rid.clone(),
            record_json: self.ingested.record_json.clone(),
            artifacts,
            total_bytes,
        }
    }

    /// 落盘 6 个产物（原子替换；父目录自动创建）。
    pub fn write_to_dir(&self, out_dir: &Path) -> Result<Vec<WrittenFile>, String> {
        self.ingested.write_to_dir(out_dir)
    }
}

/// 原子写：先写同目录临时文件，再 rename 覆盖目标。
///
/// 目的：任何时刻目标路径要么是「旧的完整文件」要么是「新的完整文件」，
/// 不会出现被截断的半个产物（iOS 后台被杀/磁盘满时尤其重要）。
/// 临时文件带 pid + 自增序号，多线程/多进程同名 rid 也不会互相踩。
fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("建目录 {}: {e}", parent.display()))?;
    }
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(format!(
        ".tmp-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp = PathBuf::from(tmp);

    std::fs::write(&tmp, bytes).map_err(|e| format!("写 {}（临时文件 {}）: {e}", path.display(), tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("改名 {} → {}: {e}", tmp.display(), path.display()));
    }
    Ok(())
}

#[inline]
fn ms_since(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

#[inline]
fn nonzero_u64(n: usize) -> Option<u64> {
    if n == 0 {
        None
    } else {
        Some(n as u64)
    }
}

// ---------------------------------------------------------------------------
// 表名 → layer / tbl
// ---------------------------------------------------------------------------

/// 表名 → 层（与 `upload.ts::layerOf` 逐字一致）。
pub fn layer_of(table: &str) -> &'static str {
    match table {
        "signal" => "signal",
        "events" => "events",
        _ => "metrics",
    }
}

/// 表名 → metrics 子表名；signal/events → `None`。
pub fn tbl_of(table: &str) -> Option<String> {
    if layer_of(table) == "metrics" {
        Some(table.to_string())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// catalog 摘要（wasm `summaryJson()` 的唯一实现）
// ---------------------------------------------------------------------------

/// JSON 数字：非有限值写 `null`（JSON 没有 NaN）。
fn jnum(x: f64) -> String {
    if x.is_finite() {
        // 6 位小数足够：时间是毫秒级，率值和 SQI 都是 [0,1] 或 bpm
        format!("{x:.6}")
    } else {
        "null".to_string()
    }
}

/// 生产者标记白名单：字母/数字/`_`/`-`/`.`，1..=32 字符；不合法则回落 `"unknown"`。
fn sanitize_source(source: &str) -> String {
    let ok = !source.is_empty()
        && source.len() <= 32
        && source
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
    if ok {
        source.to_string()
    } else {
        "unknown".to_string()
    }
}

/// catalog 的 `record` 字段（JSON 字符串，可直接 POST 给 Worker）。
///
/// **wasm 与原生共用这一份**：`wasm.rs::summaryJson` 以前内联了这段逻辑，
/// 抽出来是为了 iOS 端产出与网页**逐字节相同**的 record 摘要。
/// 输出格式被 golden/对账脚本依赖，**任何字符都别改**（包括字段顺序与 6 位小数）。
pub fn summary_json(rec: &Record, beats: &Beats) -> String {
    summary_json_with_source(rec, beats, "web-wasm")
}

/// 同 [`summary_json`]，但显式指定 `source` 字段（网页写 `web-wasm`、CLI 写 `file`、
/// iOS 端上 ingest 写 `ios-ingest`）。除 `source` 外字段完全一致。
pub fn summary_json_with_source(rec: &Record, beats: &Beats, source: &str) -> String {
    // Worker `validateRecord` 用 `optString(raw, "source", where, 32)`：只接受 ≤32 字符。
    // 这里同时做字符白名单，防止调用方传入引号/控制字符把 JSON 弄坏。
    let source = sanitize_source(source);
    let n_samples = rec.len();
    let n_valid = rec.n_valid();
    let t0 = rec.meta.t0_unix_ms;
    let t_end = rec.meta.sample_ts_ms(n_samples.saturating_sub(1));
    let duration_h = if rec.meta.fs > 0 {
        n_samples as f64 / rec.meta.fs as f64 / 3600.0
    } else {
        f64::NAN
    };
    let valid_pct = if n_samples > 0 {
        100.0 * n_valid as f64 / n_samples as f64
    } else {
        f64::NAN
    };

    // n_beats（含末拍）不进 catalog：records 表没有这一列，只认 n_rr/n_nn
    let n_nn = beats.beats.iter().filter(|b| b.is_nn).count();
    // 只有带后继 RR 的拍才算"有效间期"：末拍 rr 是 NaN，不能算进去
    // （否则 mean_sqi 变 NaN、n_rr 多 1，与 Python 的 events 表行数对不上）
    let n_rr = beats.beats.iter().filter(|b| b.rr_ms.is_finite()).count();

    let mean_sqi = if n_rr > 0 {
        beats
            .beats
            .iter()
            .filter(|b| b.rr_ms.is_finite())
            .map(|b| b.quality as f64)
            .sum::<f64>()
            / n_rr as f64
    } else {
        f64::NAN
    };

    format!(
        concat!(
            "{{",
            "\"rid\":\"{rid}\",",
            "\"t0\":\"{t0}\",",
            "\"t_end\":\"{t_end}\",",
            "\"n_samples\":{n_samples},",
            "\"n_valid\":{n_valid},",
            "\"valid_pct\":{valid_pct},",
            "\"duration_h\":{duration_h},",
            "\"n_rr\":{n_rr},",
            "\"n_nn\":{n_nn},",
            "\"mean_sqi\":{mean_sqi},",
            "\"signal_version\":\"{sv}\",",
            "\"events_version\":\"{ev}\",",
            "\"metrics_version\":\"{mv}\",",
            "\"source\":\"{source}\"",
            "}}"
        ),
        rid = rec.meta.rid,
        t0 = crate::types::unix_ms_to_iso8601(t0),
        t_end = crate::types::unix_ms_to_iso8601(t_end),
        n_samples = n_samples,
        n_valid = n_valid,
        valid_pct = jnum(valid_pct),
        duration_h = jnum(duration_h),
        n_nn = n_nn,
        n_rr = n_rr,
        mean_sqi = jnum(mean_sqi),
        sv = crate::SIGNAL_VERSION,
        ev = crate::EVENTS_VERSION,
        mv = crate::METRICS_VERSION,
        source = source.as_str(),
    )
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// `er1lib.ecg.encode_delta` 的等价实现（造合法 `.dat` 用；与 decode 测试同源）。
    fn encode_delta(samples: &[i16]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut value: i32 = 0;
        for &t in samples {
            let target = t as i32;
            let d = target - value;
            if (-126..=126).contains(&d) {
                out.push((d & 0xFF) as u8);
            } else if (127..=382).contains(&d) {
                out.push(0x7F);
                out.push((d - 127) as u8);
            } else if (-382..=-127).contains(&d) {
                out.push(0x81);
                out.push((-d - 127) as u8);
            } else {
                out.push(0x80);
                out.push((target & 0xFF) as u8);
                out.push(((target >> 8) & 0xFF) as u8);
            }
            value = target;
        }
        out
    }

    /// 造一份**完全合法**的 `.dat`（10 B 头 + 差分样本区 + 20 B 尾，CRC 自算）。
    fn synth_dat(samples: &[i16], recording_time: u32) -> Vec<u8> {
        let mut body = Vec::with_capacity(10 + samples.len() + 20);
        // 10 字节头：decode_dat 只校验长度/magic/CRC/样本数，不校验内容
        body.extend_from_slice(&[0x01, 0xEA, 0x07, 0x0A, 0x11, 0x16, 0x14, 0x23, 0x00, 0x00]);
        body.extend_from_slice(&encode_delta(samples));
        let crc = crate::decode::crc16_ccitt_false(&body);
        let mut out = body;
        out.extend_from_slice(&recording_time.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&[0u8; 10]);
        out.extend_from_slice(&crate::decode::DAT_MAGIC.to_le_bytes());
        out
    }

    /// 10 分钟「1 Hz 正弦」——幅度 1500 ADU（≈3.7 mV），保证检峰器能检出 ~600 拍。
    fn synth_ecg_dat() -> Vec<u8> {
        let n = 125 * 600;
        let samples: Vec<i16> = (0..n)
            .map(|i| {
                let phase = i % 125;
                let dist = (phase as isize - 62).abs();
                if dist < 4 {
                    (1500.0 * (1.0 - dist as f64 / 4.0)).round() as i16
                } else {
                    0
                }
            })
            .collect();
        synth_dat(&samples, 600)
    }

    #[test]
    fn ingest_synthetic_bytes_and_order() {
        let rid = "R20261018230251";
        let dat = synth_ecg_dat();
        let run = ingest_dat_at_run(&dat, rid, Some(1_792_246_840_000), "ios-ingest").unwrap();

        // 顺序 == build_bundle 顺序
        let tables: Vec<&str> = run.ingested.artifacts.iter().map(|a| a.table.as_str()).collect();
        assert_eq!(
            tables,
            ["signal", "events", "hr_1min", "hrv_5min", "hourly", "record_summary"]
        );
        // layer / tbl / key
        for a in &run.ingested.artifacts {
            assert_eq!(a.layer, layer_of(&a.table));
            assert_eq!(a.tbl.is_some(), a.layer == "metrics");
            assert_eq!(a.key, crate::types::r2_key(&a.table, rid));
        }
        // 6 个产物都非空；record_json 的 rid 是入参
        assert!(run.ingested.artifacts.iter().all(|a| !a.bytes.is_empty()));
        assert!(run.ingested.record_json.contains("\"rid\":\"R20261018230251\""));
        assert_eq!(run.stats.n_samples, 125 * 600);
    }

    #[test]
    fn manifest_matches_upload_ts_file_entry() {
        let rid = "R20261018230251";
        let dat = synth_ecg_dat();
        let run = ingest_dat_at_run(&dat, rid, Some(1_792_246_840_000), "ios-ingest").unwrap();
        let m = run.manifest();

        assert_eq!(m.rid, rid);
        assert_eq!(m.artifacts.len(), 6);
        assert_eq!(m.total_bytes, m.artifacts.iter().map(|a| a.len).sum::<u64>());

        // sha256 与长度自洽 + 小写十六进制
        for a in &m.artifacts {
            assert_eq!(a.sha256.len(), 64);
            assert!(a.sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert_eq!(a.t0.as_deref(), Some(run.t0_iso.as_str()));
            assert_eq!(a.t_end.as_deref(), Some(run.t_end_iso.as_str()));
            assert!(a.version.is_some());
        }
        let by = |t: &str| m.artifacts.iter().find(|a| a.table == t).unwrap();
        // rows 规则（upload.ts）
        assert_eq!(by("signal").rows, Some(run.stats.n_samples as u64));
        assert_eq!(by("events").rows, Some(run.stats.n_rr as u64));
        for t in ["hr_1min", "hrv_5min", "hourly", "record_summary"] {
            assert_eq!(by(t).rows, None, "{t} rows 必须 null");
            assert_eq!(by(t).tbl.as_deref(), Some(t));
            assert_eq!(by(t).version.as_deref(), Some(crate::METRICS_VERSION));
        }
        // tbl 规则：signal/events 必须 null
        assert_eq!(by("signal").tbl, None);
        assert_eq!(by("events").tbl, None);
        assert_eq!(by("signal").version.as_deref(), Some(crate::SIGNAL_VERSION));
        assert_eq!(by("events").version.as_deref(), Some(crate::EVENTS_VERSION));
    }

    #[test]
    fn ingest_to_dir_writes_r2_layout() {
        let rid = "R20261018230251";
        let dat = synth_ecg_dat();
        let dir = std::env::temp_dir().join(format!(
            "ecg-ingest-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let m = ingest_dat_to_dir_at(&dat, rid, &dir, Some(1_792_246_840_000)).unwrap();
        // 6 个文件都按 r2_key 落盘
        for a in &m.artifacts {
            let p = dir.join(&a.key);
            let got = std::fs::read(&p).unwrap_or_else(|e| panic!("读 {}: {e}", p.display()));
            assert_eq!(got.len() as u64, a.len);
            assert_eq!(crate::sha256::hex_digest(&got), a.sha256);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pinned_computed_at_is_reproducible() {
        let rid = "R20261018230251";
        let dat = synth_ecg_dat();
        let a = ingest_dat_at_run(&dat, rid, Some(1_792_246_840_000), "ios-ingest").unwrap();
        let b = ingest_dat_at_run(&dat, rid, Some(1_792_246_840_000), "ios-ingest").unwrap();
        assert_eq!(a.ingested.artifacts.len(), b.ingested.artifacts.len());
        for (x, y) in a.ingested.artifacts.iter().zip(&b.ingested.artifacts) {
            assert_eq!(x.bytes, y.bytes, "表 {} 在 pin 下必须逐字节相等", x.table);
        }
        assert_eq!(a.ingested.record_json, b.ingested.record_json);
        // 不同 pin → parquet 必须变（否则 pin 没接上），但 signal（ECGL0）不变
        let c = ingest_dat_at_run(&dat, rid, Some(1_792_246_841_000), "ios-ingest").unwrap();
        let sig_a = &a.ingested.artifacts[0].bytes;
        let sig_c = &c.ingested.artifacts[0].bytes;
        assert_eq!(sig_a, sig_c, "signal 不含 computed_at，pin 不该影响它");
        let ev_a = &a.ingested.artifacts[1].bytes;
        let ev_c = &c.ingested.artifacts[1].bytes;
        assert_ne!(ev_a, ev_c, "events 含 computed_at，pin 变了字节就该变");
    }

    #[test]
    fn summary_json_format_is_stable() {
        let rid = "R20261018230251";
        let dat = synth_ecg_dat();
        let run = ingest_dat_at_run(&dat, rid, Some(1_792_246_840_000), "ios-ingest").unwrap();
        let s = &run.ingested.record_json;
        // 字段顺序/固定值（wasm summaryJson 的输出格式，重构前逐字节基线）
        assert!(s.starts_with(&format!(
            "{{\"rid\":\"{rid}\",\"t0\":\"2026-10-18T15:02:51.000Z\",\
             \"t_end\":\"2026-10-18T15:12:50.992Z\",\"n_samples\":75000,\
             \"n_valid\":75000,\"valid_pct\":100.000000,\"duration_h\":0.166667,"
        )));
        // 版本号取 lib.rs 的常量：bump 版本本身不该让这条用例红，
        // 本用例守的是字段顺序 / 标点 / 小数位，以及 `source` 必须最后一项。
        assert!(s.ends_with(&format!(
            "\"signal_version\":\"{sv}\",\"events_version\":\"{ev}\",\
             \"metrics_version\":\"{mv}\",\"source\":\"ios-ingest\"}}",
            sv = crate::SIGNAL_VERSION,
            ev = crate::EVENTS_VERSION,
            mv = crate::METRICS_VERSION,
        )));
    }

    #[test]
    fn rejects_truncated_and_garbage() {
        assert!(ingest_dat(b"", "R20261018230251").is_err());
        let mut dat = synth_ecg_dat();
        dat.pop();
        assert!(ingest_dat(&dat, "R20261018230251").is_err());
        let mut dat = synth_ecg_dat();
        let n = dat.len();
        dat[n - 1] ^= 0xFF;
        assert!(ingest_dat(&dat, "R20261018230251").is_err());
    }

    #[test]
    fn env_pin_parse() {
        // 解析逻辑本身不依赖进程环境（避免测试并行时互相污染）
        let parse = |s: &str| s.trim().parse::<i64>().ok();
        assert_eq!(parse("1792246840000"), Some(1_792_246_840_000));
        assert_eq!(parse(" 1792246840000 "), Some(1_792_246_840_000));
        assert_eq!(parse("abc"), None);
        assert_eq!(parse(""), None);
    }
}
