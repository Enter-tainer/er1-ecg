use chrono::Timelike;
use clap::{Args, ValueEnum};
use serde::Serialize;

use crate::analysis::{
    build_time_blocks, detect_elevated_bouts, records_overlapping, ElevatedBout, TimeBlockSummary,
};
use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::{CliError, Result};
use crate::output::{day_bounds_shanghai, parse_ymd, round_opt, to_shanghai_dt, today_shanghai, write_json};
use crate::parquet_read::{read_hourly, read_hr_1min, read_hrv_5min, HourlyRow, Hr1Min, Hrv5Min};

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum DayFreq {
    #[value(name = "1h")]
    H1,
    #[value(name = "30m")]
    M30,
    #[value(name = "5m")]
    M5,
    #[value(name = "1m")]
    M1,
}

#[derive(Debug, Clone, Args)]
pub struct DayArgs {
    /// Local calendar date (YYYY-MM-DD; defaults to today in Asia/Shanghai)
    pub date: Option<String>,
    /// Aggregation resolution: 1h, 30m, 5m, or 1m
    #[arg(long, value_enum, default_value_t = DayFreq::H1)]
    pub freq: DayFreq,
    /// Optional local start clock filter (HH:MM)
    #[arg(long)]
    pub from: Option<String>,
    /// Optional local end clock filter (HH:MM)
    #[arg(long)]
    pub to: Option<String>,
}

fn parse_hhmm(raw: &str) -> Result<u32> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 2 {
        return Err(CliError::InvalidArgs(format!(
            "Invalid time \"{raw}\". Expected HH:MM."
        )));
    }
    let h: u32 = parts[0]
        .parse()
        .map_err(|_| CliError::InvalidArgs(format!("Invalid hour in \"{raw}\"")))?;
    let m: u32 = parts[1]
        .parse()
        .map_err(|_| CliError::InvalidArgs(format!("Invalid minute in \"{raw}\"")))?;
    if h > 23 || m > 59 {
        return Err(CliError::InvalidArgs(format!(
            "Time out of range \"{raw}\". Expected 00:00..23:59."
        )));
    }
    Ok(h * 60 + m)
}

#[derive(Serialize)]
struct MinuteRowOut {
    time: String,
    mean_hr: Option<f64>,
    hr_p05: Option<f64>,
    hr_p95: Option<f64>,
    min_hr: Option<f64>,
    max_hr: Option<f64>,
    artifact_pct: Option<f64>,
    sqi: Option<f64>,
}

#[derive(Serialize)]
struct FiveMinRowOut {
    time: String,
    mean_hr: Option<f64>,
    rmssd: Option<f64>,
    sdnn: Option<f64>,
    dfa_a1: Option<f64>,
    lf_hf: Option<f64>,
    hf_nu: Option<f64>,
    dc_ms: Option<f64>,
    sqi: Option<f64>,
    usable: bool,
}

#[derive(Serialize)]
struct DayOutput {
    day: String,
    freq: String,
    records: Vec<String>,
    daily: Option<serde_json::Map<String, serde_json::Value>>,
    elevated_bouts_ge100: Vec<ElevatedBout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocks: Option<Vec<TimeBlockSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rows_5m: Option<Vec<FiveMinRowOut>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rows_1m: Option<Vec<MinuteRowOut>>,
}

pub fn run(client: &Er1Client, args: &DayArgs, global: &GlobalOpts) -> Result<i32> {
    let date = match args.date.as_deref() {
        Some(s) => parse_ymd(s, "day")?,
        None => today_shanghai(),
    };
    let day_s = date.format("%Y-%m-%d").to_string();
    let (day_start, day_end) = day_bounds_shanghai(date);
    let from_min = args.from.as_deref().map(parse_hhmm).transpose()?;
    let to_min = args.to.as_deref().map(parse_hhmm).transpose()?;

    let in_clock_window = |ts_sec: f64| -> bool {
        if ts_sec < day_start || ts_sec >= day_end {
            return false;
        }
        if from_min.is_none() && to_min.is_none() {
            return true;
        }
        let Some(dt) = to_shanghai_dt(ts_sec) else {
            return false;
        };
        let mins = dt.hour() * 60 + dt.minute();
        if let Some(f) = from_min {
            if mins < f {
                return false;
            }
        }
        if let Some(t) = to_min {
            if mins > t {
                return false;
            }
        }
        true
    };

    let daily_resp = client.list_daily(Some(&day_s), Some(&day_s), true)?;
    let daily_row = daily_resp.rows.into_iter().next();

    let records = client.list_all_records()?;
    let matched = records_overlapping(&records, day_start, day_end);
    let matched_ids: Vec<String> = matched.iter().map(|r| r.record_id.clone()).collect();

    let mut hr1: Vec<Hr1Min> = Vec::new();
    let mut hrv5: Vec<Hrv5Min> = Vec::new();
    let mut hourly: Vec<HourlyRow> = Vec::new();
    for rec in matched {
        for f in &rec.files {
            if f.layer != "metrics" {
                continue;
            }
            match f.tbl.as_deref() {
                Some("hr_1min") => {
                    let b = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hr1.extend(read_hr_1min(b)?);
                }
                Some("hrv_5min") if !matches!(args.freq, DayFreq::M1) => {
                    let b = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hrv5.extend(read_hrv_5min(b)?);
                }
                Some("hourly") if matches!(args.freq, DayFreq::H1) => {
                    let b = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hourly.extend(read_hourly(b)?);
                }
                _ => {}
            }
        }
    }

    hr1.retain(|r| in_clock_window(r.ts_sec));
    hrv5.retain(|r| in_clock_window(r.ts_sec));
    hourly.retain(|r| in_clock_window(r.ts_sec));
    hr1.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));
    hrv5.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));
    hourly.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));

    let bouts = detect_elevated_bouts(&hr1, 100.0);
    let freq_str = match args.freq {
        DayFreq::H1 => "1h",
        DayFreq::M30 => "30m",
        DayFreq::M5 => "5m",
        DayFreq::M1 => "1m",
    }
    .to_string();

    let mut blocks = None;
    let mut rows_5m = None;
    let mut rows_1m = None;

    match args.freq {
        DayFreq::H1 => {
            blocks = Some(build_time_blocks(&hr1, &hrv5, &hourly, 60));
        }
        DayFreq::M30 => {
            blocks = Some(build_time_blocks(&hr1, &hrv5, &hourly, 30));
        }
        DayFreq::M5 => {
            rows_5m = Some(
                hrv5.iter()
                    .map(|r| FiveMinRowOut {
                        time: to_shanghai_dt(r.ts_sec)
                            .map(|d| d.format("%H:%M").to_string())
                            .unwrap_or_default(),
                        mean_hr: round_opt(r.mean_hr, 1),
                        rmssd: round_opt(r.rmssd, 1),
                        sdnn: round_opt(r.sdnn, 1),
                        dfa_a1: round_opt(r.dfa_a1, 2),
                        lf_hf: round_opt(r.lf_hf, 2),
                        hf_nu: round_opt(r.hf_nu, 1),
                        dc_ms: round_opt(r.dc_ms, 1),
                        sqi: round_opt(r.mean_sqi, 3),
                        usable: r.usable,
                    })
                    .collect(),
            );
        }
        DayFreq::M1 => {
            rows_1m = Some(
                hr1.iter()
                    .map(|r| MinuteRowOut {
                        time: to_shanghai_dt(r.ts_sec)
                            .map(|d| d.format("%H:%M").to_string())
                            .unwrap_or_default(),
                        mean_hr: round_opt(r.mean_hr, 1),
                        hr_p05: round_opt(r.hr_p05, 1),
                        hr_p95: round_opt(r.hr_p95, 1),
                        min_hr: round_opt(r.min_hr, 1),
                        max_hr: round_opt(r.max_hr, 1),
                        artifact_pct: r.artifact_frac.map(|v| (v * 1000.0).round() / 10.0),
                        sqi: round_opt(r.mean_sqi, 3),
                    })
                    .collect(),
            );
        }
    }

    let out = DayOutput {
        day: day_s.clone(),
        freq: freq_str,
        records: matched_ids,
        daily: daily_row,
        elevated_bouts_ge100: bouts,
        blocks,
        rows_5m,
        rows_1m,
    };

    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!("=== Day Detail: {} (freq={}) ===", out.day, out.freq);
        if !out.elevated_bouts_ge100.is_empty() {
            println!("Elevated HR bouts (>=100 bpm):");
            for b in &out.elevated_bouts_ge100 {
                println!(
                    "  {}–{} ({}m): mean={:.1} med={:.1} peak={:.1} spread={} sqi={}",
                    b.start,
                    b.end,
                    b.minutes,
                    b.mean_hr,
                    b.median_hr,
                    b.peak_1m_hr,
                    b.spread_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                    b.sqi_median.map(|v| format!("{v:.3}")).unwrap_or_else(|| "-".into()),
                );
            }
            println!();
        }
        let f1 = |v: Option<f64>| v.map(|x| format!("{x:.1}")).unwrap_or_else(|| "-".into());
        let f2 = |v: Option<f64>| v.map(|x| format!("{x:.2}")).unwrap_or_else(|| "-".into());
        if let Some(blks) = &out.blocks {
            println!(
                "{:<11} {:>5} {:>11} {:>6} {:>5} {:>5} {:>5} {:>4}",
                "TIME", "HR", "MIN-MAX", "RMSSD", "DFA1", "HFnu", ">100m", "ECT"
            );
            for b in blks {
                println!(
                    "{:<11} {:>5} {:>5}-{:<5} {:>6} {:>5} {:>5} {:>5} {:>4}",
                    b.time,
                    f1(b.hr_median),
                    f1(b.hr_min),
                    f1(b.hr_max),
                    f1(b.rmssd_median),
                    f2(b.dfa_a1_median),
                    f1(b.hf_nu_median),
                    b.active_min,
                    b.ectopic_count
                );
            }
        } else if let Some(r5) = &out.rows_5m {
            println!(
                "{:<5} {:>5} {:>6} {:>6} {:>5} {:>6} {:>5} {:>5} {:>5}",
                "TIME", "HR", "RMSSD", "SDNN", "DFA1", "LF/HF", "HFnu", "DC", "SQI"
            );
            for r in r5 {
                println!(
                    "{:<5} {:>5} {:>6} {:>6} {:>5} {:>6} {:>5} {:>5} {:>5}",
                    r.time,
                    f1(r.mean_hr),
                    f1(r.rmssd),
                    f1(r.sdnn),
                    f2(r.dfa_a1),
                    f2(r.lf_hf),
                    f1(r.hf_nu),
                    f1(r.dc_ms),
                    r.sqi.map(|v| format!("{v:.3}")).unwrap_or_else(|| "-".into())
                );
            }
        } else if let Some(r1) = &out.rows_1m {
            println!(
                "{:<5} {:>5} {:>11} {:>5} {:>5}",
                "TIME", "HR", "P05-P95", "ART%", "SQI"
            );
            for r in r1 {
                println!(
                    "{:<5} {:>5} {:>5}-{:<5} {:>5} {:>5}",
                    r.time,
                    f1(r.mean_hr),
                    f1(r.hr_p05),
                    f1(r.hr_p95),
                    f1(r.artifact_pct),
                    r.sqi.map(|v| format!("{v:.3}")).unwrap_or_else(|| "-".into())
                );
            }
        }
    }
    Ok(0)
}
