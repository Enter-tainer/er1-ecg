// 全量基准 + 字节一致性参照（维护者用的统一口径，所有版本共用这一个程序）。
//
//   cargo run --release -p ecg-core --example bench_all -- <datdir> [选项]
//
// 选项：
//   --write <dir>   按 R2 布局写出 6 个 parquet（<dir>/<table>/record_id=<rid>/data.parquet），
//                   供 sha256 逐字节对比
//   --jobs N        跨记录并行度（默认 1）。N>1 测"回刷吞吐"，N=1 测"单记录延迟"
//   --repeat R      每个记录重复 R 次取 min（默认 1）
//   --tables        额外做逐表 parquet 耗时分解（会重复算一次，只用于定位）
//
// 输出：每次运行一行 CSV 到 stdout（字段见打印表头），最后一段 SUMMARY。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use palc::Parser;

#[derive(Clone, Default)]
struct Row {
    rid: String,
    dat_bytes: u64,
    samples: usize,
    peaks: usize,
    beats: usize,
    read_ms: f64,
    decode_ms: f64,
    mv_ms: f64,
    peaks_ms: f64,
    beats_ms: f64,
    bundle_ms: f64,
    write_ms: f64,
    compute_ms: f64,
    total_ms: f64,
    signal_bytes: usize,
    bundle_bytes: usize,
    out_bytes: u64,
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

fn run_one(p: &Path, write_dir: Option<&Path>, tables: bool) -> Result<Row, String> {
    let rid = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("record")
        .to_string();
    let mut row = Row { rid: rid.clone(), ..Default::default() };

    let t_all = Instant::now();

    let t = Instant::now();
    let bytes = std::fs::read(p).map_err(|e| format!("读 {}: {e}", p.display()))?;
    row.read_ms = ms(t);
    row.dat_bytes = bytes.len() as u64;

    let t = Instant::now();
    let rec = ecg_core::decode::decode_dat(&bytes, &rid)?;
    row.decode_ms = ms(t);
    row.samples = rec.len();

    let t = Instant::now();
    let mv = rec.to_mv();
    row.mv_ms = ms(t);

    let t = Instant::now();
    let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    row.peaks_ms = ms(t);
    row.peaks = peaks.len();
    drop(mv);

    let t = Instant::now();
    let beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
    row.beats_ms = ms(t);
    row.beats = beats.len();
    drop(peaks);

    // 生产路径：指标 + 6 张表编码（= ecg-cli 的那一步）
    let t = Instant::now();
    let bundle = ecg_core::parquet_out::build_bundle_at(&rec, &beats, 1_700_000_000_000);
    row.bundle_ms = ms(t);
    row.bundle_bytes = bundle.tables.iter().map(|(_, v)| v.len()).sum();
    row.signal_bytes = bundle
        .tables
        .iter()
        .find(|(n, _)| n == "signal")
        .map(|(_, v)| v.len())
        .unwrap_or(0);

    if tables {
        // 逐表分解（诊断用，重复计算，不计入 total）
        for name in ecg_core::parquet_out::TABLES {
            let t = Instant::now();
            let r = ecg_core::parquet_out::write_table(name, &rec, &beats);
            eprintln!(
                "  TABLE {rid} {name:<15} {:>9.1} ms  {}",
                ms(t),
                match r {
                    Ok(v) => format!("{} B", v.len()),
                    Err(e) => e,
                }
            );
        }
    }

    if let Some(dir) = write_dir {
        let t = Instant::now();
        for (name, data) in &bundle.tables {
            let path = dir.join(ecg_core::types::r2_key(name, &rid));
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("建目录: {e}"))?;
            }
            std::fs::write(&path, data).map_err(|e| format!("写 {}: {e}", path.display()))?;
            row.out_bytes += data.len() as u64;
        }
        row.write_ms = ms(t);
    }

    row.total_ms = ms(t_all);
    row.compute_ms = row.total_ms - row.read_ms - row.write_ms;
    Ok(row)
}

/// 全量基准 + 跨记录并行度扫描（所有版本共用这一个口径）。
#[derive(Parser, Debug)]
struct Cli {
    /// 含 .dat 的目录
    datdir: PathBuf,

    /// 按 R2 布局写出 6 个 parquet（<dir>/<table>/record_id=<rid>/data.parquet），供 sha256 对比
    #[arg(long, value_name = "DIR")]
    write: Option<PathBuf>,

    /// 跨记录并行度：N>1 测「回刷吞吐」，N=1 测「单记录延迟」
    #[arg(long, default_value_t = 1)]
    jobs: usize,

    /// 每条记录重复 R 次，取最小值
    #[arg(long, default_value_t = 1)]
    repeat: usize,

    /// 额外做逐表 parquet 耗时分解（会重复算一次指标，只用于定位）
    #[arg(long)]
    tables: bool,
}

fn main() {
    let cli = Cli::parse();
    let datdir = cli.datdir;
    let write_dir = cli.write;
    let jobs = cli.jobs.max(1);
    let repeat = cli.repeat.max(1);
    let tables = cli.tables;

    let mut files: Vec<PathBuf> = std::fs::read_dir(&datdir)
        .unwrap_or_else(|e| panic!("读目录 {}: {e}", datdir.display()))
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    files.sort();
    if files.is_empty() {
        eprintln!("目录里没有文件: {}", datdir.display());
        std::process::exit(2);
    }

    println!(
        "rid,dat_bytes,samples,peaks,beats,read_ms,decode_ms,mv_ms,peaks_ms,beats_ms,bundle_ms,write_ms,compute_ms,total_ms,signal_bytes,bundle_bytes,out_bytes"
    );

    let wall = Instant::now();
    let rows: Vec<Row> = if jobs == 1 {
        let mut v = Vec::new();
        for f in &files {
            let mut best: Option<Row> = None;
            for _ in 0..repeat {
                let r = run_one(f, write_dir.as_deref(), tables).unwrap_or_else(|e| panic!("{e}"));
                if best.as_ref().map(|b| r.total_ms < b.total_ms).unwrap_or(true) {
                    best = Some(r);
                }
            }
            let r = best.unwrap();
            println!(
                "{},{},{},{},{},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{:.2},{},{},{}",
                r.rid, r.dat_bytes, r.samples, r.peaks, r.beats, r.read_ms, r.decode_ms, r.mv_ms,
                r.peaks_ms, r.beats_ms, r.bundle_ms, r.write_ms, r.compute_ms, r.total_ms,
                r.signal_bytes, r.bundle_bytes, r.out_bytes
            );
            v.push(r);
        }
        v
    } else {
        // 跨记录并行：记录级任务队列，每线程独立处理
        let out: Mutex<Vec<Row>> = Mutex::new(Vec::new());
        std::thread::scope(|s| {
            for _ in 0..jobs {
                s.spawn(|| {
                    loop {
                        let next: Option<&PathBuf> = {
                            // 用一个全局游标分派任务
                            let mut guard = CURSOR.lock().unwrap();
                            let idx = *guard;
                            *guard += 1;
                            files.get(idx)
                        };
                        let Some(f) = next else { break };
                        let mut best: Option<Row> = None;
                        for _ in 0..repeat {
                            let r = run_one(f, write_dir.as_deref(), tables)
                                .unwrap_or_else(|e| panic!("{e}"));
                            if best.as_ref().map(|b| r.total_ms < b.total_ms).unwrap_or(true) {
                                best = Some(r);
                            }
                        }
                        out.lock().unwrap().push(best.unwrap());
                    }
                });
            }
        });
        let mut v = out.into_inner().unwrap();
        v.sort_by(|a, b| a.rid.cmp(&b.rid));
        v
    };
    let wall_ms = ms(wall);

    // ---------------- SUMMARY ----------------
    let n = rows.len();
    let samples: usize = rows.iter().map(|r| r.samples).sum();
    let peaks: usize = rows.iter().map(|r| r.peaks).sum();
    let compute: f64 = rows.iter().map(|r| r.compute_ms).sum();
    let read: f64 = rows.iter().map(|r| r.read_ms).sum();
    let write: f64 = rows.iter().map(|r| r.write_ms).sum();
    let bundle_ms: f64 = rows.iter().map(|r| r.bundle_ms).sum();
    let peaks_ms: f64 = rows.iter().map(|r| r.peaks_ms).sum();
    let decode_ms: f64 = rows.iter().map(|r| r.decode_ms).sum();
    let mv_ms: f64 = rows.iter().map(|r| r.mv_ms).sum();
    let beats_ms: f64 = rows.iter().map(|r| r.beats_ms).sum();
    let out_bytes: u64 = rows.iter().map(|r| r.out_bytes).sum();

    println!("---");
    println!("SUMMARY records={n} jobs={jobs} repeat={repeat} wall_ms={wall_ms:.1}");
    println!("SUMMARY samples={samples} peaks={peaks} out_bytes={out_bytes}");
    println!(
        "SUMMARY sum_stage_ms read={read:.1} decode={decode_ms:.1} mv={mv_ms:.1} peaks={peaks_ms:.1} beats={beats_ms:.1} bundle={bundle_ms:.1} write={write:.1}"
    );
    println!(
        "SUMMARY sum_compute_ms={compute:.1} throughput_samples_per_s={:.0} x_realtime={:.0}",
        samples as f64 / (wall_ms / 1000.0),
        (samples as f64 / 125.0) / (wall_ms / 1000.0)
    );
    if n > 0 {
        let mean_total = rows.iter().map(|r| r.total_ms).sum::<f64>() / n as f64;
        let max_total = rows.iter().map(|r| r.total_ms).fold(0.0, f64::max);
        println!("SUMMARY mean_total_ms={mean_total:.1} max_total_ms={max_total:.1}");
        println!(
            "SUMMARY bytes_per_point={:.4}",
            rows.iter().map(|r| r.bundle_bytes as f64 / r.samples as f64).sum::<f64>() / n as f64
        );
    }
}

static CURSOR: Mutex<usize> = Mutex::new(0);
