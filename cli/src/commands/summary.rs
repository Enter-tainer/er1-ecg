use std::collections::BTreeMap;

use chrono::Duration;
use clap::Args;
use serde::Serialize;

use crate::analysis::{
    compute_stats, daily_f64, daily_i64, daily_str, deduplicate_workouts, summarize_sleep,
    workout_label, DistStats, SleepSummaryStats,
};
use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{day_bounds_shanghai, parse_ymd, round_val, today_shanghai, write_json};

#[derive(Debug, Clone, Args)]
pub struct SummaryArgs {
    /// Window length in days (ignored when --from is set)
    #[arg(long, default_value_t = 30)]
    pub days: i64,
    /// Start date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub from: Option<String>,
    /// End date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub to: Option<String>,
}

#[derive(Serialize)]
struct EcgSummary {
    total_days: usize,
    valid_days_ge12h: usize,
    coverage_pct: Option<DistStats>,
    mean_sqi: Option<DistStats>,
    resting_hr: Option<DistStats>,
    rest_hr: Option<DistStats>,
    rest_rmssd: Option<DistStats>,
    rest_sdnn: Option<DistStats>,
    rest_dfa_a1: Option<DistStats>,
    rest_dc_ms: Option<DistStats>,
    sdnn: Option<DistStats>,
    rmssd: Option<DistStats>,
    lf_hf: Option<DistStats>,
    hf_nu: Option<DistStats>,
    night_hr_clock: Option<DistStats>,
    day_hr_clock: Option<DistStats>,
    hr_dip_pct: Option<DistStats>,
    hr_dip_normal_pct: Option<f64>,
    cos_peak_hour: Option<DistStats>,
    active_min: Option<DistStats>,
    ectopic_count: Option<DistStats>,
    couplets_days: usize,
    triplets_days: usize,
    nsvt_days: usize,
    pause_candidate_days: usize,
}

#[derive(Serialize)]
struct WorkoutTypeStat {
    label: String,
    sessions: usize,
    total_min: f64,
    avg_min: f64,
}

#[derive(Serialize)]
struct WorkoutSummary {
    total_sessions_dedup: usize,
    total_min: f64,
    sessions_per_week: f64,
    by_type: Vec<WorkoutTypeStat>,
}

#[derive(Serialize)]
struct HealthSummaryOutput {
    from: String,
    to: String,
    span_days: i64,
    ecg: EcgSummary,
    sleep: SleepSummaryStats,
    workouts: WorkoutSummary,
}

pub fn run(client: &Er1Client, args: &SummaryArgs, global: &GlobalOpts) -> Result<i32> {
    let to_date = match args.to.as_deref() {
        Some(s) => parse_ymd(s, "to")?,
        None => today_shanghai(),
    };
    let from_date = match args.from.as_deref() {
        Some(s) => parse_ymd(s, "from")?,
        None => to_date - Duration::days((args.days.max(1)) - 1),
    };
    let span_days = (to_date - from_date).num_days() + 1;
    let from_s = from_date.format("%Y-%m-%d").to_string();
    let to_s = to_date.format("%Y-%m-%d").to_string();

    let daily = client.list_daily(Some(&from_s), Some(&to_s), true)?;
    let nights = client.list_sleep(&from_s, &to_s)?;
    let (w_from, _) = day_bounds_shanghai(from_date);
    let (_, w_to) = day_bounds_shanghai(to_date);
    let raw_workouts = client.list_workouts(w_from, w_to)?;
    let dedup_w = deduplicate_workouts(&raw_workouts);

    let valid: Vec<_> = daily
        .rows
        .iter()
        .filter(|r| daily_i64(r, "coverage_min").unwrap_or(0) >= 720)
        .collect();

    let col = |k: &str| -> Vec<f64> { valid.iter().filter_map(|r| daily_f64(r, k)).collect() };
    let all_col_i = |k: &str| -> Vec<f64> {
        daily
            .rows
            .iter()
            .filter_map(|r| daily_i64(r, k).map(|v| v as f64))
            .collect()
    };

    let dip_rel: Vec<_> = valid
        .iter()
        .filter(|r| daily_i64(r, "hr_dip_reliable").unwrap_or(0) == 1)
        .collect();
    let hr_dip_normal_pct = if !dip_rel.is_empty() {
        let ok_n = dip_rel
            .iter()
            .filter(|r| daily_i64(r, "hr_dip_normal").unwrap_or(0) == 1)
            .count();
        Some(round_val(100.0 * ok_n as f64 / dip_rel.len() as f64, 1))
    } else {
        None
    };

    let ecg = EcgSummary {
        total_days: daily.rows.len(),
        valid_days_ge12h: valid.len(),
        coverage_pct: compute_stats(
            &daily
                .rows
                .iter()
                .filter_map(|r| daily_f64(r, "coverage_pct"))
                .collect::<Vec<_>>(),
        ),
        mean_sqi: compute_stats(&col("mean_sqi")),
        resting_hr: compute_stats(&col("resting_hr")),
        rest_hr: compute_stats(&col("rest_hr")),
        rest_rmssd: compute_stats(&col("rest_rmssd")),
        rest_sdnn: compute_stats(&col("rest_sdnn")),
        rest_dfa_a1: compute_stats(&col("rest_dfa_a1")),
        rest_dc_ms: compute_stats(&col("rest_dc_ms")),
        sdnn: compute_stats(&col("sdnn")),
        rmssd: compute_stats(&col("rmssd")),
        lf_hf: compute_stats(&col("lf_hf")),
        hf_nu: compute_stats(&col("hf_nu")),
        night_hr_clock: compute_stats(&col("night_hr_clock")),
        day_hr_clock: compute_stats(&col("day_hr_clock")),
        hr_dip_pct: compute_stats(&col("hr_dip_pct")),
        hr_dip_normal_pct,
        cos_peak_hour: compute_stats(&col("cos_peak_hour")),
        active_min: compute_stats(&col("active_min")),
        ectopic_count: compute_stats(&all_col_i("ectopic_count")),
        couplets_days: daily
            .rows
            .iter()
            .filter(|r| daily_i64(r, "couplets").unwrap_or(0) > 0)
            .count(),
        triplets_days: daily
            .rows
            .iter()
            .filter(|r| daily_i64(r, "triplets").unwrap_or(0) > 0)
            .count(),
        nsvt_days: daily
            .rows
            .iter()
            .filter(|r| daily_i64(r, "nsvt").unwrap_or(0) > 0)
            .count(),
        pause_candidate_days: daily
            .rows
            .iter()
            .filter(|r| daily_i64(r, "pause_candidate_gt2s").unwrap_or(0) > 0)
            .count(),
    };

    let sleep = summarize_sleep(&nights);

    let mut w_types: BTreeMap<String, (usize, f64)> = BTreeMap::new();
    let mut total_w_min = 0.0;
    for w in &dedup_w {
        let lbl = workout_label(w.activity_type);
        let m = w.duration_s / 60.0;
        total_w_min += m;
        let entry = w_types.entry(lbl).or_insert((0, 0.0));
        entry.0 += 1;
        entry.1 += m;
    }
    let mut by_type: Vec<WorkoutTypeStat> = w_types
        .into_iter()
        .map(|(label, (sessions, mins))| WorkoutTypeStat {
            label,
            sessions,
            total_min: round_val(mins, 1),
            avg_min: round_val(mins / (sessions as f64), 1),
        })
        .collect();
    by_type.sort_by(|a, b| b.sessions.cmp(&a.sessions).then_with(|| b.total_min.total_cmp(&a.total_min)));

    let weeks = (span_days as f64 / 7.0).max(1.0 / 7.0);
    let workouts = WorkoutSummary {
        total_sessions_dedup: dedup_w.len(),
        total_min: round_val(total_w_min, 1),
        sessions_per_week: round_val(dedup_w.len() as f64 / weeks, 2),
        by_type,
    };

    let out = HealthSummaryOutput {
        from: from_s.clone(),
        to: to_s.clone(),
        span_days,
        ecg,
        sleep,
        workouts,
    };

    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!("=== ER1 Health Summary ({from_s} to {to_s}, {span_days} days) ===");
        println!(
            "ECG: {} days ({} valid >=12h)",
            out.ecg.total_days, out.ecg.valid_days_ge12h
        );
        let fmt_s = |s: &Option<DistStats>| match s {
            Some(d) => format!("med={:.1} [IQR {:.1}-{:.1}]", d.median, d.p25, d.p75),
            None => "-".into(),
        };
        println!("  resting_hr : {}", fmt_s(&out.ecg.resting_hr));
        println!("  rest_hr    : {}", fmt_s(&out.ecg.rest_hr));
        println!("  rest_rmssd : {}", fmt_s(&out.ecg.rest_rmssd));
        println!("  sdnn       : {}", fmt_s(&out.ecg.sdnn));
        println!("  rest_dc_ms : {}", fmt_s(&out.ecg.rest_dc_ms));
        println!(
            "  lf_hf      : {}",
            out.ecg
                .lf_hf
                .as_ref()
                .map(|d| format!("med={:.2} [IQR {:.2}-{:.2}]", d.median, d.p25, d.p75))
                .unwrap_or_else(|| "-".into())
        );
        println!(
            "  hr_dip_pct : {} (normal {}%)",
            fmt_s(&out.ecg.hr_dip_pct),
            out.ecg
                .hr_dip_normal_pct
                .map(|v| format!("{v:.1}"))
                .unwrap_or_else(|| "-".into())
        );
        println!(
            "  rhythm     : ectopic {}, couplets_days={}, triplets_days={}, nsvt_days={}, pause_cand_days={}",
            fmt_s(&out.ecg.ectopic_count),
            out.ecg.couplets_days,
            out.ecg.triplets_days,
            out.ecg.nsvt_days,
            out.ecg.pause_candidate_days
        );
        println!();
        println!(
            "Sleep: {} nights ({} complete >=3h, {} partial <3h)",
            out.sleep.total_nights, out.sleep.complete_nights, out.sleep.partial_nights
        );
        if let Some(tst) = &out.sleep.tst_min {
            println!(
                "  onset={} | wake={} | TST med={:.2}h (mean {:.2}h) | Deep {}% | REM {}% | >=7h {}%",
                out.sleep.onset_median.as_deref().unwrap_or("-"),
                out.sleep.wake_median.as_deref().unwrap_or("-"),
                tst.median / 60.0,
                tst.mean / 60.0,
                out.sleep.deep_pct_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                out.sleep.rem_pct_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                out.sleep.pct_ge_7h.map(|v| format!("{v:.0}")).unwrap_or_else(|| "-".into()),
            );
        }
        println!();
        println!(
            "Workouts: {} sessions ({:.1}/wk, {:.0} min total)",
            out.workouts.total_sessions_dedup,
            out.workouts.sessions_per_week,
            out.workouts.total_min
        );
        for t in &out.workouts.by_type {
            println!(
                "  {:<10} {:>3} sessions | {:>6.0} min (avg {:.1}m)",
                t.label, t.sessions, t.total_min, t.avg_min
            );
        }
        if let Some(last) = daily.rows.last() {
            println!(
                "\nLatest daily row: {} (cov={:.0}%, RHR={}, rest_rmssd={})",
                daily_str(last, "day").unwrap_or("-"),
                daily_f64(last, "coverage_pct").unwrap_or(0.0),
                daily_f64(last, "resting_hr")
                    .map(|v| format!("{v:.1}"))
                    .unwrap_or_else(|| "-".into()),
                daily_f64(last, "rest_rmssd")
                    .map(|v| format!("{v:.1}"))
                    .unwrap_or_else(|| "-".into()),
            );
        }
    }
    Ok(0)
}
