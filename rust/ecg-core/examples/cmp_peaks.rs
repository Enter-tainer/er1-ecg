// 逐位对账工具：把 peaks / beats / 指标表 的**精确指纹**打出来，方便两个版本并排比较。
//
//   cargo run --release -p ecg-core --example cmp_peaks -- <datdir>
//
// 只输出文本（每行一条记录），不落大文件。指纹用 FNV-1a 64 位，对原始字节算。
// 用法：在 baseline 与 opt 两个版本各跑一次，`diff` 两份输出；**必须完全一致**。

use std::path::{Path, PathBuf};

use palc::Parser;

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x1000_0000_01b3);
    }
    h
}

fn f64_bytes(v: f64) -> [u8; 8] {
    v.to_bits().to_le_bytes()
}

/// 逐位对账：把 peaks / beats / 指标表的精确指纹打出来，两个版本并排 diff。
#[derive(Parser, Debug)]
struct Cli {
    /// 含 .dat 的目录（默认 lab 的 raw 目录）
    dir: Option<PathBuf>,
}

fn main() {
    let cli = Cli::parse();
    let dir = cli
        .dir
        .unwrap_or_else(|| PathBuf::from(r"<repo>\lab\data\raw"));
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .expect("读目录")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    files.sort();

    for p in files {
        let rid = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("record")
            .to_string();
        let bytes = match std::fs::read(&p) {
            Ok(b) => b,
            Err(e) => {
                println!("{rid}\tREAD_ERR\t{e}");
                continue;
            }
        };
        let rec = match ecg_core::decode::decode_dat(&bytes, &rid) {
            Ok(r) => r,
            Err(e) => {
                println!("{rid}\tDECODE_ERR\t{e}");
                continue;
            }
        };
        let mv = rec.to_mv();
        let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
        let beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
        let tables = ecg_core::metrics::compute(&beats);

        // peaks 指纹：index(u32 LE) + frac(f32 bits LE)
        let mut pk: Vec<u8> = Vec::with_capacity(peaks.len() * 8);
        for i in 0..peaks.len() {
            pk.extend_from_slice(&peaks.index[i].to_le_bytes());
            pk.extend_from_slice(&peaks.frac[i].to_bits().to_le_bytes());
        }

        // beats 指纹：所有影响产出的字段
        let mut bt: Vec<u8> = Vec::with_capacity(beats.len() * 40);
        for b in beats.beats.iter() {
            bt.extend_from_slice(&b.peak_index.to_le_bytes());
            bt.extend_from_slice(&b.peak_frac.to_bits().to_le_bytes());
            bt.extend_from_slice(&b.r_peak_ts_ms.to_le_bytes());
            bt.extend_from_slice(&b.rr_ms.to_bits().to_le_bytes());
            bt.push(b.is_nn as u8);
            bt.extend_from_slice(&b.quality.to_bits().to_le_bytes());
            bt.extend_from_slice(&b.rr_ratio_local.to_bits().to_le_bytes());
            bt.extend_from_slice(&b.rr_local_median_ms.to_bits().to_le_bytes());
            bt.push(b.missed_beat_suspect as u8);
        }

        // 指标指纹：把 4 张表的 Debug 文本拼起来（字段级完全覆盖，含 Option 与 NaN）
        let mut mt = String::new();
        mt.push_str(&format!("hr1={:?}", tables.hr_1min));
        mt.push_str(&format!("hrv5={:?}", tables.hrv_5min));
        mt.push_str(&format!("hourly={:?}", tables.hourly));
        mt.push_str(&format!("sum={:?}", tables.record_summary));

        println!(
            "{}\tsamples={}\tpeaks={}\tbeats={}\tpeaks_hash={:016x}\tbeats_hash={:016x}\tmetrics_hash={:016x}",
            rid,
            rec.len(),
            peaks.len(),
            beats.len(),
            fnv1a(&pk),
            fnv1a(&bt),
            fnv1a(mt.as_bytes())
        );
        let _ = Path::new(&dir);
    }
    let _ = f64_bytes; // 保留工具函数（避免 dead_code 警告）
}
