// 生产路径分阶段剖析（维护者用的统一口径）。
//
//   cargo run --release -p ecg-core --example bench_profile -- <in.dat> [--repeat N] [--seq]
//
// 与 `bench_stages` 的区别：那条路径用 `write_table()` 逐表写，会**每表重算一次**
// `metrics::compute()`，所以"小表 350 ms"是假象。这里完全复刻 `ecg-cli` → `build_bundle`
// 的真实结构（指标只算一次，然后 6 张表并行/串行编码）。
//
// `--seq` 走串行版 build_bundle_sequential，用于量化并行收益（产出逐字节相同）。
// 输出 KEY=value，便于脚本解析。

use std::path::PathBuf;
use std::time::Instant;

use palc::Parser;

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

/// 固定时间戳：让产出可复现（否则 computed_at 列每次都变，无法逐行对账）。
const FIXED_COMPUTED_AT: i64 = 1_700_000_000_000;

/// 生产路径分阶段剖析：完全复刻 `ecg-cli` → `build_bundle_at`（指标只算一次）。
#[derive(Parser, Debug)]
struct Cli {
    /// 输入 .dat（默认用 lab 里那条 24 h 记录）
    input: Option<PathBuf>,

    /// 重复次数，取最小值
    #[arg(long, default_value_t = 5)]
    repeat: usize,

    /// 走串行版 build_bundle_sequential，用于量化并行收益（产出逐字节相同）
    #[arg(long)]
    seq: bool,
}

fn main() {
    let cli = Cli::parse();
    let dat = cli.input.unwrap_or_else(|| {
        PathBuf::from(r"<repo>\lab\data\raw\R20261027223833.dat")
    });
    let repeat = cli.repeat.max(1);
    let seq = cli.seq;
    let path = dat.as_path();
    let rid = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("record")
        .to_string();

    let bytes = std::fs::read(&dat).expect("读 .dat");
    let mut best: Option<(f64, Vec<(String, f64)>)> = None;

    for _ in 0..repeat {
        let mut stages: Vec<(String, f64)> = Vec::new();
        let t_all = Instant::now();

        let t = Instant::now();
        let rec = ecg_core::decode::decode_dat(&bytes, &rid).expect("decode");
        stages.push(("decode".into(), ms(t)));

        let t = Instant::now();
        let mv = rec.to_mv();
        stages.push(("to_mv".into(), ms(t)));

        let t = Instant::now();
        let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
        stages.push(("rpeak".into(), ms(t)));
        drop(mv);

        let t = Instant::now();
        let beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
        stages.push(("beats".into(), ms(t)));
        drop(peaks);

        let t = Instant::now();
        let bundle = if seq {
            ecg_core::parquet_out::build_bundle_sequential(&rec, &beats, FIXED_COMPUTED_AT)
        } else {
            ecg_core::parquet_out::build_bundle_at(&rec, &beats, FIXED_COMPUTED_AT)
        };
        stages.push(("metrics_parquet".into(), ms(t)));

        let total = ms(t_all);
        let n = rec.len();
        let npeaks = beats.len();
        let sig = bundle.get("signal").map(|s| s.len()).unwrap_or(0);
        let all: usize = bundle.tables.iter().map(|(_, v)| v.len()).sum();
        stages.push(("signal_bytes".into(), sig as f64));
        stages.push(("bundle_bytes".into(), all as f64));
        stages.push(("samples".into(), n as f64));
        stages.push(("peaks".into(), npeaks as f64));
        stages.push(("total".into(), total));
        if best.as_ref().map(|(b, _)| total < *b).unwrap_or(true) {
            best = Some((total, stages));
        }
    }

    let (total, stages) = best.unwrap();
    let get = |k: &str| {
        stages
            .iter()
            .find(|(n, _)| n == k)
            .map(|(_, v)| *v)
            .unwrap_or(f64::NAN)
    };
    let n = get("samples");
    println!("rid={rid}");
    println!("samples={n:.0}");
    println!("peaks={:.0}", get("peaks"));
    for (name, v) in &stages {
        if matches!(
            name.as_str(),
            "samples" | "peaks" | "signal_bytes" | "bundle_bytes"
        ) {
            continue;
        }
        println!("{name}_ms={v:.2}");
    }
    println!("signal_bytes={:.0}", get("signal_bytes"));
    println!("bundle_bytes={:.0}", get("bundle_bytes"));
    println!("bytes_per_point={:.4}", get("bundle_bytes") / n);
    println!("total_ms={total:.2}");
    println!("throughput_Msamples_per_s={:.3}", n / (total / 1000.0) / 1e6);
    println!("x_realtime={:.0}", (n / 125.0) / (total / 1000.0));
}
