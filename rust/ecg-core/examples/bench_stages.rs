// 分阶段性能剖析：把 ecg-core 的每一步单独计时，定位真正的热点。
//
// 用法（release 才有意义）：
//   cargo run --release -p ecg-core --example bench_stages -- "C:\Users\<you>\Downloads\R20261027223833"
//
// 为什么要单独一个 example：`ecg-cli` 里 `指标 + parquet 编码` 是打包在一起计的，
// 但这两件事的可优化空间完全不同 —— 指标是纯算术（很难再快），
// parquet 里 80%+ 是 zstd 压缩（level 是关键旋钮：云端取 3，见 parquet_out.rs 的常量注释）。

use std::path::PathBuf;
use std::time::Instant;

use palc::Parser;

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

/// 分阶段剖析：把 ecg-core 的每一步单独计时，定位真正的热点。
#[derive(Parser, Debug)]
struct Cli {
    /// 输入 .dat（默认 ~/Downloads/R20261027223833）
    input: Option<PathBuf>,
}

fn main() {
    let cli = Cli::parse();
    let path = cli.input.unwrap_or_else(|| {
        PathBuf::from(format!(
            "{}\\Downloads\\R20261027223833",
            std::env::var("USERPROFILE").unwrap_or_default()
        ))
    });
    let rid = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("R19700101080000")
        .to_string();

    let mut rows: Vec<(String, f64)> = Vec::new();
    let t_all = Instant::now();

    let t = Instant::now();
    let bytes = std::fs::read(&path).expect("读 .dat");
    rows.push(("读文件".into(), ms(t)));
    let file_mb = bytes.len() as f64 / 1048576.0;

    let t = Instant::now();
    let rec = ecg_core::decode::decode_dat(&bytes, &rid).expect("decode");
    rows.push((format!("decode（{} → {} 样本）", rid, rec.len()), ms(t)));
    let n = rec.len() as f64;

    let t = Instant::now();
    let mv = rec.to_mv();
    rows.push(("adc → mV（f32）".into(), ms(t)));

    let t = Instant::now();
    let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    rows.push((format!("R 峰检测（{} 拍）", peaks.len()), ms(t)));

    let t = Instant::now();
    let beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
    rows.push(("RR / NN / 质量标记".into(), ms(t)));

    let t = Instant::now();
    let tables = ecg_core::metrics::compute(&beats);
    rows.push(("指标计算（4 张表）".into(), ms(t)));

    // 逐表 parquet 编码：signal 是 1000 万行，其余都只有几十~几十万行。
    // 注意用 write_table_inner 并复用上面算好的 tables —— 若改用 write_table()，
    // 它会为**每一张表**重算一次全部指标（约 210 ms × 6），占比会算高一大截。
    let mut total_pq = 0.0;
    let computed_at = 1_790_000_000_000i64; // 固定值，让数字可复现
    for name in ["signal", "events", "hr_1min", "hrv_5min", "hourly", "record_summary"] {
        let t = Instant::now();
        let out =
            ecg_core::parquet_out::write_table_inner(name, &rec, &beats, &tables, computed_at);
        let elapsed = ms(t);
        total_pq += elapsed;
        match out {
            Ok(v) => rows.push((format!("parquet:{name}（{} B）", v.len()), elapsed)),
            Err(e) => rows.push((format!("parquet:{name} 失败: {e}"), elapsed)),
        }
    }
    rows.push(("parquet 编码合计".into(), total_pq));

    let total = ms(t_all);
    let compute = total - rows.iter().filter(|(k, _)| k == "读文件").map(|(_, v)| *v).sum::<f64>();

    println!(
        "\n文件 {}  {:.2} MB / {:.0} 样本 / {:.2} h\n",
        rid,
        file_mb,
        n,
        n / 125.0 / 3600.0
    );
    println!("{:<40}{:>10}", "阶段", "耗时");
    println!("{}", "-".repeat(52));
    for (name, v) in &rows {
        println!("{:<40}{:>9.1} ms", name, v);
    }
    println!("{}", "-".repeat(52));
    println!("{:<40}{:>9.1} ms", "总", total);
    println!("{:<40}{:>9.1} ms", "其中纯计算（不含读文件）", compute);
    println!();
    println!(
        "吞吐 {:.1} 万样本/秒 · {:.0} 拍/秒 · {:.0} 倍实时",
        n / (compute / 1000.0) / 1e4,
        peaks.len() as f64 / (compute / 1000.0),
        (n / 125.0) / (compute / 1000.0)
    );
    println!(
        "占比 parquet 编码 {:.0}% · R 峰检测 {:.0}% · 指标 {:.0}%",
        total_pq / compute * 100.0,
        rows.iter().find(|(k, _)| k.starts_with("R 峰检测")).map(|(_, v)| *v).unwrap_or(0.0) / compute * 100.0,
        rows.iter().find(|(k, _)| k.starts_with("指标计算")).map(|(_, v)| *v).unwrap_or(0.0) / compute * 100.0,
    );
}
