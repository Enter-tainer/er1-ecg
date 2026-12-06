//! 端到端表级对账（bucket 组装逻辑）。
//!
//! 输入是真实 L1 `events` 的前 3 小时（`tests/fixtures/events_head.tsv`，
//! 由 `.tmp/mk_events_fixture.py` 从 `data/events` 导出），重放成 `Beats` 后
//! 调用 [`ecg_core::metrics::compute`]，把三张桶级表的**每一格**写成 TSV：
//!
//! * `target/tables-e2e/hr_1min.tsv`
//! * `target/tables-e2e/hrv_5min.tsv`
//! * `target/tables-e2e/hourly.tsv`
//!
//! 再由 `tests/compare_tables.py` 与 `data/metrics/*` 的同名表逐格比对
//! （公式对账见 `metrics_reconcile.rs`；这里验证的是**分桶/聚合**口径）。
//!
//! 跑法：
//! ```powershell
//! cd rust; cargo test --release -p ecg-core --test tables_e2e -- --nocapture
//! cd ..;  .venv\Scripts\python.exe rust\ecg-core\tests\compare_tables.py
//! ```

use std::fs;
use std::path::Path;

use ecg_core::metrics::{compute, Hr1MinRow, Hrv5MinRow, HourlyRow};
use ecg_core::types::{Beat, Beats};

const FIXTURE: &str = "tests/fixtures/events_head.tsv";

fn load_beats() -> Option<Beats> {
    let p = Path::new(FIXTURE);
    if !p.exists() {
        eprintln!("跳过：缺 {FIXTURE}（需要 data/events 才能导出）");
        return None;
    }
    let text = fs::read_to_string(p).ok()?;
    let mut beats = Vec::new();
    for (ln, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        assert_eq!(f.len(), 6, "第 {} 行列数不对: {}", ln + 1, line);
        beats.push(Beat {
            peak_index: 0,
            peak_frac: 0.0,
            r_peak_ts_ms: f[0].parse().expect("ts"),
            rr_ms: f[1].parse::<f64>().expect("rr") as f32,
            is_nn: f[2] == "1",
            quality: f[3].parse::<f64>().expect("quality") as f32,
            rr_ratio_local: f[4].parse::<f64>().expect("rr_ratio") as f32,
            rr_local_median_ms: 0.0,
            artifact_suspect: false,
            missed_beat_suspect: f[5] == "1",
            ..Default::default()
        });
    }
    Some(Beats { beats })
}

fn num(v: Option<f64>) -> String {
    match v {
        Some(x) if x.is_finite() => format!("{x:.17e}"),
        _ => "NA".to_string(),
    }
}

fn num_f64(v: f64) -> String {
    format!("{v:.17e}")
}

fn boolean(v: bool) -> String {
    if v { "1" } else { "0" }.to_string()
}

fn write_hr1min(rows: &[Hr1MinRow], path: &Path) {
    let mut s = String::new();
    for r in rows {
        s.push_str(
            &[
                r.ts_ms.to_string(),
                r.n_beats.to_string(),
                num_f64(r.mean_hr as f64),
                num_f64(r.min_hr as f64),
                num_f64(r.max_hr as f64),
                num_f64(r.mean_rr_ms as f64),
                num_f64(r.artifact_frac),
                num_f64(r.mean_sqi as f64),
                num_f64(r.hours_since_start),
                num_f64(r.hr_p05 as f64),
                num_f64(r.hr_p95 as f64),
            ]
            .join("\t"),
        );
        s.push('\n');
    }
    fs::write(path, s).unwrap();
}

fn write_hrv5min(rows: &[Hrv5MinRow], path: &Path) {
    let mut s = String::new();
    for r in rows {
        s.push_str(
            &[
                r.ts_ms.to_string(),
                r.n_beats.to_string(),
                r.n_nn.to_string(),
                num_f64(r.mean_sqi),
                num_f64(r.artifact_frac),
                num(r.mean_hr),
                num(r.min_hr),
                num(r.max_hr),
                num(r.sdnn),
                num(r.rmssd),
                num(r.mean_nn),
                num(r.pnn50),
                num(r.sd1),
                num(r.sd2),
                num(r.sd1_sd2),
                num(r.poincare_ellipse_area),
                num(r.dfa_a1),
                num(r.dfa_a2),
                num(r.dc_ms),
                num(r.ac_ms),
                num(r.tp_ms2),
                num(r.vlf_ms2),
                num(r.lf_ms2),
                num(r.hf_ms2),
                num(r.lf_nu),
                num(r.hf_nu),
                num(r.lf_hf),
                boolean(r.usable),
            ]
            .join("\t"),
        );
        s.push('\n');
    }
    fs::write(path, s).unwrap();
}

fn write_hourly(rows: &[HourlyRow], path: &Path) {
    let mut s = String::new();
    for r in rows {
        s.push_str(
            &[
                r.hour_ts_ms.to_string(),
                r.n_beats.to_string(),
                num_f64(r.mean_hr),
                num_f64(r.min_hr),
                num_f64(r.max_hr),
                num_f64(r.mean_sqi),
                num_f64(r.artifact_frac),
                num(r.sdnn),
                num(r.rmssd),
                num(r.pnn50),
                num(r.hti),
                num(r.tinn),
                num(r.tachycardia_burden_pct),
                num(r.bradycardia_burden_pct),
                num(r.ectopic_burden_pct),
                num(r.ectopic_per_hour),
                r.rr_gt2s_count.to_string(),
                r.pause_count_gt2s.to_string(),
                r.pause_count_gt3s.to_string(),
                r.missed_beat_suspect_count.to_string(),
            ]
            .join("\t"),
        );
        s.push('\n');
    }
    fs::write(path, s).unwrap();
}

fn write_record_summary(rows: &[ecg_core::metrics::RecordSummaryRow], path: &Path) {
    let mut s = String::new();
    for r in rows {
        s.push_str(
            &[
                r.t0_ms.to_string(),
                r.t_end_ms.to_string(),
                num_f64(r.duration_h),
                r.n_beats.to_string(),
                r.n_nn.to_string(),
                num_f64(r.nn_pct),
                num_f64(r.mean_hr),
                num_f64(r.min_hr),
                num_f64(r.max_hr),
                num_f64(r.mean_sqi),
                num(r.sdnn_record),
                num(r.rmssd_record),
                num(r.pnn50_record),
                num(r.hti_record),
                num(r.sd1_record),
                num(r.sd2_record),
                num(r.sdann),
                num(r.sdnn_index),
                r.n_5min_segments.map(|v| v.to_string()).unwrap_or_else(|| "NA".to_string()),
                num(r.tp_ms2),
                num(r.vlf_ms2),
                num(r.lf_ms2),
                num(r.hf_ms2),
                num(r.lf_nu),
                num(r.hf_nu),
                num(r.lf_hf),
                num(r.irregular_burden_pct),
                num(r.irregular_window_count.map(|v| v as f64)),
                num(r.irregular_window_total.map(|v| v as f64)),
                num_f64(r.usable_hours),
                r.n_hrv_windows.to_string(),
            ]
            .join("\t"),
        );
        s.push('\n');
    }
    fs::write(path, s).unwrap();
}

#[test]
fn dump_bucket_tables_for_python_comparison() {
    let beats = match load_beats() {
        Some(b) => b,
        None => return,
    };
    assert!(beats.len() > 1000, "fixture 太小: {}", beats.len());
    let t = compute(&beats);

    let dir = Path::new("target/tables-e2e");
    fs::create_dir_all(dir).unwrap();
    write_hr1min(&t.hr_1min, &dir.join("hr_1min.tsv"));
    write_hrv5min(&t.hrv_5min, &dir.join("hrv_5min.tsv"));
    write_hourly(&t.hourly, &dir.join("hourly.tsv"));
    write_record_summary(&t.record_summary, &dir.join("record_summary.tsv"));
    println!(
        "events={} → hr_1min={} 行, hrv_5min={} 行, hourly={} 行, summary={} 行",
        beats.len(),
        t.hr_1min.len(),
        t.hrv_5min.len(),
        t.hourly.len(),
        t.record_summary.len()
    );
    // 前 3 小时：180 分钟内约 179 个非空分钟桶；36 个 5min 桶；4 个小时桶
    assert!(t.hr_1min.len() >= 170, "minutes={}", t.hr_1min.len());
    assert!(t.hrv_5min.len() >= 34, "5min={}", t.hrv_5min.len());
    assert!(t.hourly.len() >= 3, "hours={}", t.hourly.len());
}
