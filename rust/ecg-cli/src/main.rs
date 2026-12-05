//! `ecg-cli` —— 原生入口。
//!
//! 用途有三：
//! 1. **回刷**：把本地 `inbox/` 里的 `.dat` 直接产出 R2 布局的 parquet 目录，
//!    再由上传脚本推到 R2（不需要开浏览器）。
//! 2. **对账**：与 `nk2/` 的 Python 产出口径并排比较。
//! 3. **验证**：CI 里跑一条真实记录，确认 wasm 与原生走同一条代码路径。
//!
//! 用法：
//! ```text
//! ecg-cli <path/to/R20261027223833> [--out DIR] [--rid RID] [--json]
//! ```
//! 输出布局与 R2 键一致（见 `ecg_core::types::r2_key`）：
//! * `DIR/signal/record_id=<RID>/data.ecgl0`（L0 波形，ECGL0 容器）
//! * `DIR/events/record_id=<RID>/data.parquet`（其余 5 张都是 parquet）

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

mod golden;
mod l0cmd;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // ---- ECGL0 子命令（SPEC §6）：先分派，保持旧用法 `<dat> [--out ...]` 不变 ----
    match args.first().map(|s| s.as_str()) {
        Some("l0-encode") => return l0cmd::cmd_encode(&args[1..]),
        Some("l0-decode") => return l0cmd::cmd_decode(&args[1..]),
        Some("l0-bench") => return l0cmd::cmd_bench(&args[1..]),
        Some("l0-ingest") => return l0_ingest(&args[1..]),
        Some("l0-golden") => return golden::cmd_golden(&args[1..]),
        _ => {}
    }
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        eprintln!("用法: ecg-cli <dat> [--out DIR] [--rid RID] [--json]");
        eprintln!("      ecg-cli l0-ingest <in.ecgl0> --rid RID [--out DIR] [--json]");
        eprintln!();
        eprintln!("{}", l0cmd::usage());
        return ExitCode::from(2);
    }

    let dat_path = PathBuf::from(&args[0]);
    let mut out_dir = PathBuf::from("out-cli");
    let mut rid: Option<String> = None;
    let mut as_json = false;
    let mut no_write = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    out_dir = PathBuf::from(v);
                }
            }
            "--rid" => {
                i += 1;
                rid = args.get(i).cloned();
            }
            "--json" => as_json = true,
            "--no-write" => no_write = true,
            other => {
                eprintln!("未知参数: {other}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }

    let rid = rid.unwrap_or_else(|| rid_from_path(&dat_path));

    match run(&dat_path, &rid, &out_dir, no_write) {
        Ok(stats) => {
            if as_json {
                println!("{stats}");
            } else {
                println!("rid={rid}");
                println!("{stats}");
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("失败: {e}");
            ExitCode::FAILURE
        }
    }
}

/// 从文件名推导 rid，规则对齐网页入库页 `upload.ts::ridOf`：
/// 去掉 `.dat` 扩展名，再取 `R` + 14 位数字（忽略 `_2` / `-copy` 这类副本后缀），统一大写。
fn rid_from_path(path: &Path) -> String {
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let stem = name
        .strip_suffix(".dat")
        .or_else(|| name.strip_suffix(".DAT"))
        .unwrap_or(name);
    let bytes = stem.as_bytes();
    if bytes.len() >= 15 && (bytes[0] == b'R' || bytes[0] == b'r') {
        let head = &stem[..15];
        if head[1..].bytes().all(|b| b.is_ascii_digit()) {
            return head.to_ascii_uppercase();
        }
    }
    "R19700101080000".to_string()
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

/// `ecg-cli l0-ingest <in.ecgl0> --rid RID [--out DIR] [--json]`
///
/// 从 **ECGL0 容器**回刷全链路：解出 adc → 同一条 ingest 流水线 → 6 个 R2 对象。
/// 用途：云端只有 ECGL0/parquet（没有原始 `.dat`）时，用最新计算核重算派生对象
/// （例如 `hr_1min` 追加了新列）。与 `<dat>` 路径唯一的差别是解码阶段（`decode_dat`
/// vs `l0::decode_l0`），之后逐阶段完全同一条代码。
fn l0_ingest(args: &[String]) -> ExitCode {
    if args.is_empty() {
        eprintln!("用法: ecg-cli l0-ingest <in.ecgl0> --rid RID [--out DIR] [--json]");
        return ExitCode::from(2);
    }
    let in_path = PathBuf::from(&args[0]);
    let mut out_dir = PathBuf::from("out-cli");
    let mut rid: Option<String> = None;
    let mut as_json = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    out_dir = PathBuf::from(v);
                }
            }
            "--rid" => {
                i += 1;
                rid = args.get(i).cloned();
            }
            "--json" => as_json = true,
            other => {
                eprintln!("未知参数: {other}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }
    let Some(rid) = rid else {
        eprintln!("l0-ingest 需要 --rid RYYYYMMDDHHMMSS");
        return ExitCode::from(2);
    };

    let t_all = Instant::now();
    let bytes = match std::fs::read(&in_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("读 {}: {e}", in_path.display());
            return ExitCode::FAILURE;
        }
    };
    let t = Instant::now();
    let dec = match ecg_core::l0::decode_l0(&bytes) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("ECGL0 解码失败: {e}");
            return ExitCode::FAILURE;
        }
    };
    let decode_ms = ms(t);

    let meta = ecg_core::types::RecordMeta {
        rid: rid.clone(),
        t0_unix_ms: dec.t0_unix_ms,
        fs: dec.fs_hz,
    };
    let rec = ecg_core::types::Record { meta, adc: dec.adc };

    let mut run = match ecg_core::ingest::ingest_record_at_run(
        rec,
        ecg_core::ingest::computed_at_from_env(),
        "file",
        "decode (ecgl0→adc)",
    ) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("ingest 失败: {e}");
            return ExitCode::FAILURE;
        }
    };
    run.timings[0].ms = decode_ms;

    let written = match run.write_to_dir(&out_dir) {
        Ok(w) => w,
        Err(e) => {
            eprintln!("落盘失败: {e}");
            return ExitCode::FAILURE;
        }
    };
    let stats = run.stats;
    let mut report = format!(
        "rid={rid}\nsamples={} valid={} peaks={} beats={} tables={}\n",
        stats.n_samples,
        stats.n_valid,
        stats.n_peaks,
        stats.n_beats,
        written.len()
    );
    for w in &written {
        report.push_str(&format!("  {}: {} B -> {}\n", w.table, w.bytes, w.path.display()));
    }
    report.push_str(&format!("\n总耗时 {:.1} ms\n", ms(t_all)));
    if as_json {
        println!("{report}");
    } else {
        print!("{report}");
    }
    ExitCode::SUCCESS
}

fn run(dat_path: &Path, rid: &str, out_dir: &Path, no_write: bool) -> Result<String, String> {
    let t_begin = Instant::now();
    let mut stages: Vec<(&'static str, f64)> = Vec::new();

    let t = Instant::now();
    let bytes = std::fs::read(dat_path).map_err(|e| format!("读 {}: {e}", dat_path.display()))?;
    stages.push(("读文件", ms(t)));

    // 计算全部走 `ecg_core::ingest`（与网页 wasm / iOS FFI 共用同一份实现）。
    // 分阶段耗时由 ingest 回报（阶段名逐字一致），所以报告的每一行都与重构前相同；
    // `ECG_COMPUTED_AT_MS` 与 FFI 共用同一个解析逻辑（见 `ingest::computed_at_from_env`）。
    let run = ecg_core::ingest::ingest_dat_at_run(
        &bytes,
        rid,
        ecg_core::ingest::computed_at_from_env(),
        "file",
    )?;
    for t in &run.timings {
        stages.push((t.stage, t.ms));
    }
    let stats = run.stats;

    let mut report = format!(
        "samples={} valid={} peaks={} beats={} tables={}\n",
        stats.n_samples,
        stats.n_valid,
        stats.n_peaks,
        stats.n_beats,
        run.ingested.artifacts.len()
    );

    if no_write {
        // --no-write：只算不落盘，用来隔离「纯计算」耗时
        stages.push(("写盘", 0.0));
    } else {
        let t = Instant::now();
        // 用 R2 键作为相对路径：ecg-cli 的输出目录就是 R2 的本地镜像，
        // 这样原生路径和 wasm 路径产出的目录结构完全一致（可直接 rclone/wrangler 上传）。
        let written = run.write_to_dir(out_dir)?;
        for w in &written {
            report.push_str(&format!(
                "  {}: {} B -> {}\n",
                w.table,
                w.bytes,
                w.path.display()
            ));
        }
        stages.push(("写盘", ms(t)));
    }

    let total = ms(t_begin);

    // 用时分解 + 吞吐。纯计算 = 总时长 - 读文件 - 写盘
    let io_ms: f64 = stages
        .iter()
        .filter(|(n, _)| *n == "读文件" || *n == "写盘")
        .map(|(_, v)| *v)
        .sum();
    let compute_ms = total - io_ms;
    let n = stats.n_samples as f64;
    report.push_str(&format!(
        "\n耗时（release，单线程）\n  {:<22}{:>9.1} ms\n",
        "总", total
    ));
    for (name, v) in &stages {
        if no_write && *name == "写盘" {
            continue;
        }
        report.push_str(&format!("  {:<22}{:>9.1} ms\n", name, v));
    }
    report.push_str(&format!("  {:<22}{:>9.1} ms\n", "其中纯计算", compute_ms));

    let samples_per_s_compute = n / (compute_ms / 1000.0);
    let samples_per_s_total = n / (total / 1000.0);
    let beats_per_s = stats.n_peaks as f64 / (compute_ms / 1000.0);
    report.push_str(&format!(
        "吞吐\n  {:<10}{:>10.1} 万样本/秒（纯计算）\n  {:<10}{:>10.1} 万样本/秒（含 IO）\n  {:<10}{:>10.0} 拍/秒（纯计算）\n",
        "样本", samples_per_s_compute / 1e4, "样本", samples_per_s_total / 1e4, "拍数", beats_per_s
    ));
    Ok(report)
}
