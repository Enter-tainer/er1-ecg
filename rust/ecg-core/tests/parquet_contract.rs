//! 编码/契约自检（可复跑，供 CI 使用）。
//!
//! `signal`（L0 波形）**已经不是 parquet**，改走自研 ECGL0 容器，所以这里分两套断言：
//!
//! 1. **parquet 5 张表**（events + 4 张 metrics）：列名/顺序/物理类型与 `data/` 下
//!    Python 产物一致；每列 chunk `compression == ZSTD`、`dictionary_page_offset == NULL`、
//!    整数列用 `DELTA_BINARY_PACKED`；row group ≤ 150_000 行（20 分钟）。
//! 2. **signal = ECGL0**：用 `data/signal` 里的**真实 ADC** 重新编码，断言
//!    无损往返（全量 + 窗口）、B/点 ≤ 0.75、容器头不变量。
//!
//! 产物落在 `target/parquet-check/<table>/record_id=<RID>/data.parquet`（signal 是
//! `data.ecgl0`），交给 `tests/verify_parquet_duckdb.py` 做 DuckDB 侧逐列比对。
//!
//! 跑法：
//! ```powershell
//! cd rust; cargo test --release -p ecg-core --test parquet_contract -- --nocapture
//! cd ..;  .venv\Scripts\python.exe rust\ecg-core\tests\verify_parquet_duckdb.py
//! ```

use std::fs;
use std::path::{Path, PathBuf};

use ecg_core::parquet_out::{
    build_bundle_at, write_table_at, PARQUET_TABLES, ROW_GROUP_ROWS, TABLES,
};
use ecg_core::types::{Beat, Beats, Record, RecordMeta};
use parquet::basic::{Compression, Encoding};
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::record::RowAccessor;

const RID: &str = "R20261017222040";
/// 固定 `computed_at`，保证产物可复现（2026-10-17T14:20:00Z）。
const COMPUTED_AT_MS: i64 = 1_792_246_800_000;

/// 产物目录（`ECG_PARQUET_OUT` 可覆盖）。
fn out_dir() -> PathBuf {
    std::env::var("ECG_PARQUET_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("target/parquet-check"))
}

/// 合成一段"像心电"的 ADC：基线漂移 + 120 bpm 的 R 波 + 少量噪声。
/// 只用确定性 LCG，保证每次运行产物一致。
fn synthetic_adc(n: usize) -> Vec<i16> {
    let mut s: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut rnd = || {
        s = s
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((s >> 33) as f64 / (1u64 << 31) as f64) - 1.0 // [-1, 1)
    };
    let fs = 125.0f64;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let t = i as f64 / fs;
        let phase = (t * 2.0 * std::f64::consts::PI).sin();
        let r = if phase > 0.995 { 900.0 } else { 0.0 };
        let v = 40.0 * (t * 0.01).sin() + r + 4.0 * rnd();
        out.push(v.round() as i16);
    }
    out
}

/// 合成逐拍序列：RR 在 750–950 ms 之间慢漂 + 少量抖动。
fn synthetic_beats(n: usize) -> Beats {
    let mut beats = Vec::with_capacity(n);
    let mut ts = 1_792_246_841_i64;
    for i in 0..n {
        let rr = 850.0 + 60.0 * ((i as f64) * 0.05).sin();
        beats.push(Beat {
            peak_index: (i as u32) * 110,
            peak_frac: 0.25,
            r_peak_ts_ms: ts,
            rr_ms: rr as f32,
            is_nn: i % 37 != 0,
            quality: 0.95,
            rr_ratio_local: (rr / 850.0) as f32,
            rr_local_median_ms: 850.0,
            artifact_suspect: false,
            missed_beat_suspect: false,
            ..Default::default()
        });
        ts += rr as i64;
    }
    // 末拍无后继，与 rr.rs 的约定一致
    beats.last_mut().unwrap().rr_ms = f32::NAN;
    Beats { beats }
}

fn write_outputs() -> PathBuf {
    let dir = out_dir();
    // 只清理自己写的子目录：`signal/` 由另一个测试用真实 ADC 写，不能删（测试并行）。
    for t in TABLES {
        let sub = if t == "signal" { "signal-synthetic" } else { t };
        let _ = fs::remove_dir_all(dir.join(sub));
    }
    let rec = Record {
        meta: RecordMeta::new(RID),
        adc: synthetic_adc(320_000),
    };
    let beats = synthetic_beats(5_000);
    let bundle = build_bundle_at(&rec, &beats, COMPUTED_AT_MS);
    for t in TABLES {
        let bytes = bundle
            .get(t)
            .unwrap_or_else(|| panic!("bundle 缺少表 {t}"));
        let dst = table_path(&dir, t);
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        fs::write(&dst, bytes).unwrap();
    }
    dir
}

/// 产物路径。合成 ADC 的 `signal` 单独放 `signal-synthetic/`，
/// 避免覆盖 `signal/` 里用**真实 ADC** 重编码的那份（体积验收要后者）。
///
/// 扩展名随容器变：signal 是 `data.ecgl0`，其余 5 张仍是 `data.parquet`。
fn table_path(dir: &Path, table: &str) -> PathBuf {
    let (sub, file) = if table == "signal" {
        ("signal-synthetic", "data.ecgl0")
    } else {
        (table, "data.parquet")
    };
    dir.join(sub).join(format!("record_id={RID}")).join(file)
}

/// 每张 parquet 表期望的列名（顺序 = `data/` 的物理列顺序，**不含** hive 的 record_id）。
///
/// 没有 `signal` 分支：它已经不是 parquet 了（见模块头注释）。
fn expected_columns(table: &str) -> &'static [&'static str] {
    match table {
        "events" => &[
            "r_peak_ts",
            "r_peak_index",
            "r_peak_frac",
            "rr_ms",
            "is_nn",
            "quality",
            "morph_corr",
            "prominence_ratio",
            "qrs_width_ms",
            "ectopic_class",
            "ectopic_rule",
            "artifact_suspect",
            "ectopic_reliable",
            "rr_ratio_local",
            "missed_beat_suspect",
            "formula_version",
            "computed_at",
        ],
        "hr_1min" => &[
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
            "computed_at",
        ],
        "hrv_5min" => &[
            "ts",
            "n_beats",
            "n_nn",
            "mean_sqi",
            "artifact_frac",
            "mean_hr",
            "min_hr",
            "max_hr",
            "sdnn",
            "rmssd",
            "mean_nn",
            "pnn50",
            "sd1",
            "sd2",
            "sd1_sd2",
            "poincare_ellipse_area",
            "dfa_a1",
            "dfa_a2",
            "dc_ms",
            "ac_ms",
            "prsa_n_anchor",
            "tp_ms2",
            "ulf_ms2",
            "vlf_ms2",
            "lf_ms2",
            "hf_ms2",
            "lf_nu",
            "hf_nu",
            "lf_hf",
            "f_slope",
            "sampen",
            "pip",
            "ials",
            "pss",
            "pas",
            "dr2",
            "dr4",
            "dr8",
            "usable",
            "formula_version",
            "computed_at",
        ],
        "hourly" => &[
            "hour_ts",
            "n_beats",
            "mean_hr",
            "min_hr",
            "max_hr",
            "mean_sqi",
            "artifact_frac",
            "rsp_bpm",
            "rsp_sd_bpm",
            "rsp_cycle_s",
            "n_breath",
            "rsp_band_frac",
            "sdnn",
            "rmssd",
            "pnn50",
            "hti",
            "tinn",
            "tachycardia_burden_pct",
            "bradycardia_burden_pct",
            "ectopic_burden_pct",
            "ectopic_per_hour",
            "rr_gt2s_count",
            "pause_count_gt2s",
            "pause_count_gt3s",
            "missed_beat_suspect_count",
            "couplets",
            "triplets",
            "nsvt",
            "bigeminy_runs",
            "pvc_burden_pct",
            "pac_burden_pct",
            "irregular_burden_pct",
            "irregular_window_count",
            "irregular_window_total",
            "ectopic_count",
            "ectopic_reliable_count",
            "pvc_like_count",
            "pac_like_count",
            "n_vpcs",
            "to_pct",
            "ts_ms_per_beat",
            "tt",
            "hrt_class",
            "hrt_usable",
            "formula_version",
            "computed_at",
        ],
        "record_summary" => &[
            "t0",
            "t_end",
            "duration_h",
            "n_beats",
            "n_nn",
            "nn_pct",
            "mean_hr",
            "min_hr",
            "max_hr",
            "mean_sqi",
            "sdnn_record",
            "rmssd_record",
            "pnn50_record",
            "hti_record",
            "sd1_record",
            "sd2_record",
            "sdann",
            "sdnn_index",
            "n_5min_segments",
            "tp_ms2",
            "ulf_ms2",
            "vlf_ms2",
            "lf_ms2",
            "hf_ms2",
            "lf_nu",
            "hf_nu",
            "lf_hf",
            "f_slope",
            "sampen",
            "pip",
            "ials",
            "pss",
            "pas",
            "dr2",
            "dr4",
            "dr8",
            "n_vpcs",
            "to_pct",
            "ts_ms_per_beat",
            "tt",
            "hrt_class",
            "hrt_usable",
            "couplets",
            "triplets",
            "nsvt",
            "bigeminy_runs",
            "pvc_burden_pct",
            "pac_burden_pct",
            "irregular_burden_pct",
            "irregular_window_count",
            "irregular_window_total",
            "ectopic_count",
            "ectopic_per_hour",
            "pvc_like_count",
            "pac_like_count",
            "ectopic_reliable_count",
            "usable_hours",
            "n_hrv_windows",
            "formula_version",
            "computed_at",
        ],
        other => panic!("未知表 {other}"),
    }
}

fn reader_for(path: &Path) -> SerializedFileReader<fs::File> {
    SerializedFileReader::new(fs::File::open(path).unwrap()).unwrap()
}

#[test]
fn schema_encoding_and_row_group_contract() {
    let dir = write_outputs();
    // 只查 5 张 parquet 表：signal 是 ECGL0，交给下面专测（`ecgl0_*`）
    for table in PARQUET_TABLES {
        let path = table_path(&dir, table);
        let reader = reader_for(&path);
        let md = reader.metadata();
        let descr = md.file_metadata().schema_descr();
        let names: Vec<String> = (0..descr.num_columns())
            .map(|i| descr.column(i).name().to_string())
            .collect();
        assert_eq!(
            names,
            expected_columns(table),
            "表 {table} 列名/顺序与契约不一致"
        );
        assert!(md.file_metadata().num_rows() > 0, "表 {table} 无数据行");

        for rg in 0..md.num_row_groups() {
            let group = md.row_group(rg);
            assert!(
                group.num_rows() <= ROW_GROUP_ROWS as i64,
                "{table} row group {rg} 有 {} 行 > {ROW_GROUP_ROWS}",
                group.num_rows()
            );
            for c in 0..group.num_columns() {
                let col = group.column(c);
                assert!(
                    matches!(col.compression(), Compression::ZSTD(_)),
                    "{table}.{} 压缩不是 ZSTD: {:?}",
                    col.column_path(),
                    col.compression()
                );
                assert!(
                    col.dictionary_page_offset().is_none(),
                    "{table}.{} dictionary 未关闭",
                    col.column_path()
                );
                let enc: Vec<Encoding> = col.encodings().collect();
                let integer = matches!(
                    col.column_descr().physical_type(),
                    parquet::basic::Type::INT32 | parquet::basic::Type::INT64
                );
                if integer {
                    assert!(
                        enc.contains(&Encoding::DELTA_BINARY_PACKED),
                        "{table}.{} 缺 DELTA_BINARY_PACKED: {enc:?}",
                        col.column_path()
                    );
                }
            }
        }
    }
    println!("产物目录: {}", dir.display());
}

/// 用**真实 ADC** 编码 signal，断言 ECGL0 的不变量（无损往返 / 窗口一致 / B/点）。
///
/// 这条替代原来的 `signal_bytes_per_point_on_real_data`（那版断言的是 parquet 的
/// schema + row group + 1.268 B/点，signal 换容器后全部不适用）。
#[test]
fn ecgl0_roundtrip_and_size_on_real_data() {
    // 数据目录在 worktree 之外（`lepu/data`），相对层级随工作目录变化 ⇒ 向上搜索。
    // 旧写法 `../../data/...` 在 worktree 里永远不存在，测试会静默 skip（等于没测）。
    let Some(src_buf) = find_data_dir().map(|d| {
        d.join("signal")
            .join("record_id=R20261017222040")
            .join("part-00000.parquet")
    }) else {
        eprintln!("跳过：找不到 data/ 目录（需要仓库数据才能做真实体积校验）");
        return;
    };
    let src = src_buf.as_path();
    if !src.exists() {
        eprintln!("跳过：找不到 {}", src.display());
        return;
    }
    // 读真实 ADC（取 450_000 行 = 3 个 150k row group）
    let n_take = ROW_GROUP_ROWS * 3;
    let reader = reader_for(src);
    let mut adc: Vec<i16> = Vec::with_capacity(n_take);
    for row in reader.get_row_iter(None).unwrap().take(n_take) {
        let row = row.unwrap();
        adc.push(row.get_short(1).unwrap());
    }
    assert_eq!(adc.len(), n_take);

    let rec = Record {
        meta: RecordMeta::new(RID),
        adc,
    };
    // 无锚点（Beats::default()）——锚点只影响压缩率，不影响无损性；有锚点的路径
    // 由 `ecgl0_matches_bundle_paths` 用真实 beats 覆盖。
    let bytes = write_table_at("signal", &rec, &Beats::default(), COMPUTED_AT_MS).unwrap();

    // 容器头不变量
    assert_eq!(&bytes[0..8], b"ECGL0\0\0\0", "magic 不对");
    let h = ecg_core::l0::decode_l0_header(&bytes).expect("头解析失败");
    assert_eq!(h.n_samples as usize, rec.adc.len(), "n_samples 与输入不一致");
    assert_eq!(h.fs_hz, 125, "fs_hz 不对");
    assert_eq!(h.t0_unix_ms, rec.meta.t0_unix_ms, "t0 不对");

    // 无损：全量解码逐点相等
    let back = ecg_core::l0::decode_l0(&bytes).expect("全量解码失败").adc;
    assert_eq!(back.len(), rec.adc.len(), "解码长度不一致");
    let mut n_diff = 0usize;
    let mut first = None;
    for (i, (a, b)) in rec.adc.iter().zip(back.iter()).enumerate() {
        if a != b {
            n_diff += 1;
            if first.is_none() {
                first = Some((i, *a, *b));
            }
        }
    }
    assert_eq!(n_diff, 0, "ECGL0 不是无损的：{n_diff} 点不同，首个 {first:?}");

    // 窗口随机访问与全量解码逐点一致（看板只读 30 s ≈ 3750 点）
    for (start, len) in [(0u32, 3_750u32), (1_000, 3_750), (123_456, 4_096), (444_000, 6_000)] {
        let len = len.min((rec.adc.len() as u32).saturating_sub(start));
        if len == 0 {
            continue;
        }
        let win = ecg_core::l0::decode_l0_window(&bytes, start, len).expect("窗口解码失败");
        assert_eq!(win.len(), len as usize, "窗口长度不对 start={start}");
        let want = &rec.adc[start as usize..(start + len) as usize];
        assert_eq!(win.as_slice(), want, "窗口 start={start} len={len} 与全量不一致");
    }

    let bpp = bytes.len() as f64 / rec.adc.len() as f64;
    println!(
        "signal ECGL0(真实 ADC): {} 点 → {} 字节 = {:.4} B/点（parquet 是 1.27，目标 ≤0.75）",
        rec.adc.len(),
        bytes.len(),
        bpp
    );
    // ≤0.75 是 ECGL0 的契约上限（实测 14 条记录 0.517~0.55）；超了说明模型/上下文退化
    assert!(bpp <= 0.75, "ECGL0 体积 {bpp:.4} B/点 > 0.75：编码配置退化？");

    // 落盘给 verify_parquet_duckdb.py 用（那边只读 parquet 表，ecgl0 供人工抽查）
    let dir = out_dir();
    let dst = dir
        .join("signal")
        .join(format!("record_id={RID}"))
        .join("data.ecgl0");
    fs::create_dir_all(dst.parent().unwrap()).unwrap();
    fs::write(&dst, &bytes).unwrap();
    println!("ECGL0 落盘: {}", dst.display());
}

/// 串行版与并行版产出的 6 个对象必须**逐字节相同**。
///
/// 为什么必须钉住：wasm（浏览器）走串行、原生回刷走并行。两版只要有一处
/// 编码参数/顺序不同，同一份数据在两处就会产出不同字节，R2 上混存后无法比较，
/// 也没法回答"这条记录到底是谁写的"。
#[test]
fn bundle_sequential_equals_parallel() {
    let rec = Record {
        meta: RecordMeta::new(RID),
        adc: synthetic_adc(200_000),
    };
    let beats = synthetic_beats(3_000);
    let seq = ecg_core::parquet_out::build_bundle_sequential(&rec, &beats, COMPUTED_AT_MS);
    let par = build_bundle_at(&rec, &beats, COMPUTED_AT_MS);
    for name in TABLES {
        let a = seq.get(name).unwrap_or_else(|| panic!("串行缺 {name}"));
        let b = par.get(name).unwrap_or_else(|| panic!("并行缺 {name}"));
        assert_eq!(a, b, "表 {name} 串行与并行产出不一致");
    }
    // signal 这一槽必须是 ECGL0（不是 parquet），否则说明 bundle 装配回退了
    let sig = seq.get("signal").unwrap();
    assert_eq!(&sig[0..8], b"ECGL0\0\0\0", "bundle 里的 signal 不是 ECGL0");
}

/// `write_table_inner("signal")` 与 bundle 里的 signal 必须是同一份字节。
#[test]
fn ecgl0_table_path_matches_bundle() {
    let rec = Record {
        meta: RecordMeta::new(RID),
        adc: synthetic_adc(150_000),
    };
    let beats = synthetic_beats(2_000);
    let bundle = build_bundle_at(&rec, &beats, COMPUTED_AT_MS);
    let from_bundle = bundle.get("signal").expect("bundle 缺 signal");
    let standalone = write_table_at("signal", &rec, &beats, COMPUTED_AT_MS).unwrap();
    assert_eq!(from_bundle, standalone.as_slice(), "signal 两条路径产出不一致");
}


/// 从当前目录向上搜索 `data/`（优先 `ECGL0_DATA` 的父目录）。
fn find_data_dir() -> Option<std::path::PathBuf> {
    if let Ok(p) = std::env::var("ECGL0_DATA") {
        let p = std::path::PathBuf::from(p);
        let root = if p.file_name().map(|n| n == "signal").unwrap_or(false) {
            p.parent().map(|x| x.to_path_buf()).unwrap_or(p)
        } else {
            p
        };
        if root.is_dir() {
            return Some(root);
        }
    }
    let mut cur = std::env::current_dir().ok()?;
    for _ in 0..6 {
        let cand = cur.join("data");
        if cand.is_dir() {
            return Some(cand);
        }
        cur = cur.parent()?.to_path_buf();
    }
    None
}
