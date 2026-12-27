use std::collections::BTreeMap;

use chrono::Duration;
use clap::Args;
use serde::Serialize;

use crate::analysis::{build_time_blocks, median_f64, records_overlapping, TimeBlockSummary};
use crate::api::{Er1Client, SleepNight};
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{
    day_bounds_shanghai, parse_iso_to_epoch, parse_ymd, round_opt, round_val, to_shanghai_dt,
    today_shanghai, write_json,
};
use crate::parquet_read::{read_hourly, read_hr_1min, read_hrv_5min, HourlyRow, Hr1Min, Hrv5Min};

#[derive(Debug, Clone, Args)]
pub struct NightArgs {
    /// Wake-up date to inspect (YYYY-MM-DD; defaults to today in Asia/Shanghai)
    pub date: Option<String>,
}

#[derive(Serialize)]
struct StageCardiacStats {
    deep_hr: Option<f64>,
    core_hr: Option<f64>,
    rem_hr: Option<f64>,
    awake_hr: Option<f64>,
    deep_rmssd: Option<f64>,
    core_rmssd: Option<f64>,
    rem_rmssd: Option<f64>,
}

#[derive(Serialize)]
struct SleepCardiacSummary {
    sleep_start: Option<String>,
    sleep_end: Option<String>,
    tst_min: Option<i64>,
    tst_hours: Option<f64>,
    deep_min: Option<i64>,
    deep_pct: Option<f64>,
    core_min: Option<i64>,
    core_pct: Option<f64>,
    rem_min: Option<i64>,
    rem_pct: Option<f64>,
    waso_min: Option<i64>,
    pre_sleep_1h_hr: Option<f64>,
    asleep_hr_median: Option<f64>,
    asleep_hr_first_half: Option<f64>,
    asleep_hr_second_half: Option<f64>,
    asleep_rmssd_median: Option<f64>,
    asleep_rmssd_first_half: Option<f64>,
    asleep_rmssd_second_half: Option<f64>,
    asleep_rmssd_max_5m: Option<f64>,
    nadir_30m_hr: Option<f64>,
    nadir_time: Option<String>,
    nadir_progress_pct: Option<f64>,
    by_stage: StageCardiacStats,
}

#[derive(Serialize)]
struct HourlyAuditRow {
    hour: String,
    mean_hr: Option<f64>,
    min_hr: Option<f64>,
    rmssd: Option<f64>,
    sqi: Option<f64>,
    ectopic_count: i64,
    rr_gt2s_count: i64,
    pause_candidate_gt2s: i64,
    missed_beat_suspect_count: i64,
}

#[derive(Serialize)]
struct NightOutput {
    night: String,
    records: Vec<String>,
    daily: Option<serde_json::Map<String, serde_json::Value>>,
    sleep_cardiac: Option<SleepCardiacSummary>,
    timeline_30m: Vec<TimeBlockSummary>,
    hourly_audit: Vec<HourlyAuditRow>,
}

pub fn run(client: &Er1Client, args: &NightArgs, global: &GlobalOpts) -> Result<i32> {
    let night_date = match args.date.as_deref() {
        Some(s) => parse_ymd(s, "night")?,
        None => today_shanghai(),
    };
    let night_s = night_date.format("%Y-%m-%d").to_string();

    let nights = client.list_sleep(&night_s, &night_s)?;
    let sleep_opt: Option<&SleepNight> = nights.first();
    let daily_resp = client.list_daily(Some(&night_s), Some(&night_s), true)?;
    let daily_row = daily_resp.rows.into_iter().next();

    // Window: previous day 22:00 through wake-day 12:00 (or extended to sleep bounds + 2h)
    let (day_start, _) = day_bounds_shanghai(night_date);
    let mut win_start = day_start - 2.0 * 3600.0;
    let mut win_end = day_start + 12.0 * 3600.0;
    if let Some(sl) = sleep_opt {
        if let Some(a) = sl.sleep_start.as_deref().and_then(parse_iso_to_epoch) {
            win_start = win_start.min(a - 7200.0);
        }
        if let Some(b) = sl.sleep_end.as_deref().and_then(parse_iso_to_epoch) {
            win_end = win_end.max(b + 5400.0);
        }
    }

    let records = client.list_all_records()?;
    let matched = records_overlapping(&records, win_start, win_end);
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
                Some("hrv_5min") => {
                    let b = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hrv5.extend(read_hrv_5min(b)?);
                }
                Some("hourly") => {
                    let b = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hourly.extend(read_hourly(b)?);
                }
                _ => {}
            }
        }
    }

    hr1.retain(|r| r.ts_sec >= win_start && r.ts_sec <= win_end);
    hrv5.retain(|r| r.ts_sec >= win_start && r.ts_sec <= win_end);
    hourly.retain(|r| r.ts_sec >= win_start - 3600.0 && r.ts_sec <= win_end);
    hr1.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));
    hrv5.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));
    hourly.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));

    let sleep_cardiac = sleep_opt.map(|sl| {
        let ss_ep = sl.sleep_start.as_deref().and_then(parse_iso_to_epoch);
        let se_ep = sl.sleep_end.as_deref().and_then(parse_iso_to_epoch);
        let tst = sl.tst_min;
        let pct_of = |part: Option<i64>| -> Option<f64> {
            let t = tst.filter(|&v| v > 0)? as f64;
            let p = part? as f64;
            Some(round_val(100.0 * p / t, 1))
        };

        let mut pre_hr = Vec::new();
        let mut sl_hr_rows: Vec<&Hr1Min> = Vec::new();
        let mut sl_rm_rows: Vec<&Hrv5Min> = Vec::new();
        let mut stage_hr: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
        let mut stage_rm: BTreeMap<i64, Vec<f64>> = BTreeMap::new();

        if let (Some(a), Some(b)) = (ss_ep, se_ep) {
            for r in &hr1 {
                if let Some(h) = r.mean_hr {
                    if r.ts_sec >= a - 3600.0 && r.ts_sec < a {
                        pre_hr.push(h);
                    }
                    if r.ts_sec >= a && r.ts_sec <= b {
                        sl_hr_rows.push(r);
                        for seg in &sl.segments {
                            if (seg[1] as f64) <= r.ts_sec && r.ts_sec < (seg[2] as f64) {
                                stage_hr.entry(seg[0]).or_default().push(h);
                                break;
                            }
                        }
                    }
                }
            }
            for r in &hrv5 {
                if r.usable && r.ts_sec >= a && r.ts_sec <= b {
                    if let Some(rm) = r.rmssd {
                        sl_rm_rows.push(r);
                        for seg in &sl.segments {
                            if (seg[1] as f64) <= r.ts_sec && r.ts_sec < (seg[2] as f64) {
                                stage_rm.entry(seg[0]).or_default().push(rm);
                                break;
                            }
                        }
                    }
                }
            }
        }

        let mid = ss_ep.zip(se_ep).map(|(a, b)| (a + b) / 2.0);
        let all_sl_hr: Vec<f64> = sl_hr_rows.iter().filter_map(|r| r.mean_hr).collect();
        let h1_hr: Vec<f64> = mid
            .map(|m| {
                sl_hr_rows
                    .iter()
                    .filter(|r| r.ts_sec < m)
                    .filter_map(|r| r.mean_hr)
                    .collect()
            })
            .unwrap_or_default();
        let h2_hr: Vec<f64> = mid
            .map(|m| {
                sl_hr_rows
                    .iter()
                    .filter(|r| r.ts_sec >= m)
                    .filter_map(|r| r.mean_hr)
                    .collect()
            })
            .unwrap_or_default();

        let all_sl_rm: Vec<f64> = sl_rm_rows.iter().filter_map(|r| r.rmssd).collect();
        let h1_rm: Vec<f64> = mid
            .map(|m| {
                sl_rm_rows
                    .iter()
                    .filter(|r| r.ts_sec < m)
                    .filter_map(|r| r.rmssd)
                    .collect()
            })
            .unwrap_or_default();
        let h2_rm: Vec<f64> = mid
            .map(|m| {
                sl_rm_rows
                    .iter()
                    .filter(|r| r.ts_sec >= m)
                    .filter_map(|r| r.rmssd)
                    .collect()
            })
            .unwrap_or_default();

        let mut nadir: Option<(f64, f64)> = None;
        if sl_hr_rows.len() >= 15 {
            for r in &sl_hr_rows {
                let win: Vec<f64> = sl_hr_rows
                    .iter()
                    .filter(|x| (x.ts_sec - r.ts_sec).abs() <= 900.0)
                    .filter_map(|x| x.mean_hr)
                    .collect();
                if win.len() >= 15 {
                    if let Some(med) = median_f64(&win) {
                        if nadir.is_none_or(|(best, _)| med < best) {
                            nadir = Some((med, r.ts_sec));
                        }
                    }
                }
            }
        }
        let nadir_progress_pct = match (nadir, ss_ep, se_ep) {
            (Some((_, nt)), Some(a), Some(b)) if b > a => {
                Some(round_val(100.0 * (nt - a) / (b - a), 0))
            }
            _ => None,
        };

        SleepCardiacSummary {
            sleep_start: sl.sleep_start.clone(),
            sleep_end: sl.sleep_end.clone(),
            tst_min: tst,
            tst_hours: tst.map(|m| round_val(m as f64 / 60.0, 2)),
            deep_min: sl.deep_min,
            deep_pct: pct_of(sl.deep_min),
            core_min: sl.core_min,
            core_pct: pct_of(sl.core_min),
            rem_min: sl.rem_min,
            rem_pct: pct_of(sl.rem_min),
            waso_min: sl.waso_min,
            pre_sleep_1h_hr: round_opt(median_f64(&pre_hr), 1),
            asleep_hr_median: round_opt(median_f64(&all_sl_hr), 1),
            asleep_hr_first_half: round_opt(median_f64(&h1_hr), 1),
            asleep_hr_second_half: round_opt(median_f64(&h2_hr), 1),
            asleep_rmssd_median: round_opt(median_f64(&all_sl_rm), 1),
            asleep_rmssd_first_half: round_opt(median_f64(&h1_rm), 1),
            asleep_rmssd_second_half: round_opt(median_f64(&h2_rm), 1),
            asleep_rmssd_max_5m: round_opt(all_sl_rm.iter().copied().reduce(f64::max), 1),
            nadir_30m_hr: nadir.map(|(h, _)| round_val(h, 1)),
            nadir_time: nadir
                .and_then(|(_, t)| to_shanghai_dt(t))
                .map(|d| d.format("%H:%M").to_string()),
            nadir_progress_pct,
            by_stage: StageCardiacStats {
                deep_hr: round_opt(stage_hr.get(&4).and_then(|v| median_f64(v)), 1),
                core_hr: round_opt(stage_hr.get(&3).and_then(|v| median_f64(v)), 1),
                rem_hr: round_opt(stage_hr.get(&5).and_then(|v| median_f64(v)), 1),
                awake_hr: round_opt(stage_hr.get(&2).and_then(|v| median_f64(v)), 1),
                deep_rmssd: round_opt(stage_rm.get(&4).and_then(|v| median_f64(v)), 1),
                core_rmssd: round_opt(stage_rm.get(&3).and_then(|v| median_f64(v)), 1),
                rem_rmssd: round_opt(stage_rm.get(&5).and_then(|v| median_f64(v)), 1),
            },
        }
    });

    let timeline_30m = build_time_blocks(&hr1, &hrv5, &hourly, 30);
    let hourly_audit: Vec<HourlyAuditRow> = hourly
        .iter()
        .map(|h| HourlyAuditRow {
            hour: to_shanghai_dt(h.ts_sec)
                .map(|d| d.format("%m-%d %H:%M").to_string())
                .unwrap_or_default(),
            mean_hr: round_opt(h.mean_hr, 1),
            min_hr: round_opt(h.min_hr, 1),
            rmssd: round_opt(h.rmssd, 1),
            sqi: round_opt(h.mean_sqi, 3),
            ectopic_count: h.ectopic_count,
            rr_gt2s_count: h.rr_gt2s_count,
            pause_candidate_gt2s: h.pause_count_gt2s,
            missed_beat_suspect_count: h.missed_beat_suspect_count,
        })
        .collect();

    let out = NightOutput {
        night: night_s.clone(),
        records: matched_ids,
        daily: daily_row,
        sleep_cardiac,
        timeline_30m,
        hourly_audit,
    };

    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!(
            "=== Night Recovery Report: {} (prev {} -> {}) ===",
            out.night,
            (night_date - Duration::days(1)).format("%m-%d"),
            night_date.format("%m-%d")
        );
        println!("Records: {}", if out.records.is_empty() { "-".into() } else { out.records.join(", ") });
        if let Some(sc) = &out.sleep_cardiac {
            let f1 = |v: Option<f64>| v.map(|x| format!("{x:.1}")).unwrap_or_else(|| "-".into());
            println!(
                "Sleep  : {} -> {} ({}h, Deep {}%, Core {}%, REM {}%, WASO={}m)",
                sc.sleep_start.as_deref().and_then(|s| s.get(11..16)).unwrap_or("-"),
                sc.sleep_end.as_deref().and_then(|s| s.get(11..16)).unwrap_or("-"),
                f1(sc.tst_hours),
                f1(sc.deep_pct),
                f1(sc.core_pct),
                f1(sc.rem_pct),
                sc.waso_min.unwrap_or(0)
            );
            println!(
                "HR     : pre1h={} | asleep={} ({} -> {}) | 30m nadir={} at {} ({}%)",
                f1(sc.pre_sleep_1h_hr),
                f1(sc.asleep_hr_median),
                f1(sc.asleep_hr_first_half),
                f1(sc.asleep_hr_second_half),
                f1(sc.nadir_30m_hr),
                sc.nadir_time.as_deref().unwrap_or("-"),
                sc.nadir_progress_pct.map(|v| format!("{v:.0}")).unwrap_or_else(|| "-".into())
            );
            println!(
                "RMSSD  : asleep={} ({} -> {}) | max5m={}",
                f1(sc.asleep_rmssd_median),
                f1(sc.asleep_rmssd_first_half),
                f1(sc.asleep_rmssd_second_half),
                f1(sc.asleep_rmssd_max_5m),
            );
            println!(
                "Stages : HR(Deep={}, Core={}, REM={}) | RMSSD(Deep={}, Core={}, REM={})",
                f1(sc.by_stage.deep_hr),
                f1(sc.by_stage.core_hr),
                f1(sc.by_stage.rem_hr),
                f1(sc.by_stage.deep_rmssd),
                f1(sc.by_stage.core_rmssd),
                f1(sc.by_stage.rem_rmssd),
            );
        } else {
            println!("Sleep  : (no sleep_nights record found for {})", out.night);
        }
        println!("\n30-min timeline:");
        println!("{:<11} {:>5} {:>11} {:>6} {:>5} {:>5}", "TIME", "HR", "MIN-MAX", "RMSSD", "DFA1", "HFnu");
        for b in &out.timeline_30m {
            println!(
                "{:<11} {:>5} {:>5}-{:<5} {:>6} {:>5} {:>5}",
                b.time,
                b.hr_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                b.hr_min.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                b.hr_max.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                b.rmssd_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                b.dfa_a1_median.map(|v| format!("{v:.2}")).unwrap_or_else(|| "-".into()),
                b.hf_nu_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
            );
        }
    }
    Ok(0)
}
