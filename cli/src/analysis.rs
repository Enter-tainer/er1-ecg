use std::collections::BTreeMap;

use chrono::{Datelike, NaiveDate, Timelike};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::api::{RecordRow, SleepNight, WorkoutRow};
use crate::output::{format_hhmm_from_shifted_hours, parse_iso_to_epoch, round_opt, round_val, to_shanghai_dt};
use crate::parquet_read::{HourlyRow, Hr1Min, Hrv5Min};

#[derive(Debug, Clone, Serialize)]
pub struct DistStats {
    pub n: usize,
    pub mean: f64,
    pub std: f64,
    pub min: f64,
    pub p25: f64,
    pub median: f64,
    pub p75: f64,
    pub max: f64,
}

pub fn compute_stats(values: &[f64]) -> Option<DistStats> {
    let mut vs: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    if vs.is_empty() {
        return None;
    }
    vs.sort_by(|a, b| a.total_cmp(b));
    let n = vs.len();
    let mean = vs.iter().sum::<f64>() / (n as f64);
    let std = if n > 1 {
        let var = vs.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / ((n - 1) as f64);
        var.sqrt()
    } else {
        0.0
    };
    Some(DistStats {
        n,
        mean: round_val(mean, 2),
        std: round_val(std, 2),
        min: round_val(vs[0], 2),
        p25: round_val(percentile_sorted(&vs, 0.25), 2),
        median: round_val(percentile_sorted(&vs, 0.50), 2),
        p75: round_val(percentile_sorted(&vs, 0.75), 2),
        max: round_val(vs[n - 1], 2),
    })
}

pub fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return f64::NAN;
    }
    if n == 1 {
        return sorted[0];
    }
    let idx = (n - 1) as f64 * p.clamp(0.0, 1.0);
    let lo = idx.floor() as usize;
    let hi = idx.ceil() as usize;
    sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo as f64)
}

pub fn median_f64(values: &[f64]) -> Option<f64> {
    let mut vs: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    if vs.is_empty() {
        return None;
    }
    vs.sort_by(|a, b| a.total_cmp(b));
    Some(percentile_sorted(&vs, 0.5))
}

pub fn mean_f64(values: &[f64]) -> Option<f64> {
    let vs: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    if vs.is_empty() {
        return None;
    }
    Some(vs.iter().sum::<f64>() / (vs.len() as f64))
}

pub fn daily_f64(row: &Map<String, Value>, key: &str) -> Option<f64> {
    row.get(key)?.as_f64().filter(|v| v.is_finite())
}

pub fn daily_i64(row: &Map<String, Value>, key: &str) -> Option<i64> {
    row.get(key)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)))
}

pub fn daily_str<'a>(row: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    row.get(key)?.as_str()
}

/// Shift local clock hour so 14:00..23:59 stays 14..24 and 00:00..13:59 becomes 24..38.
pub fn shifted_local_hour(iso: &str) -> Option<f64> {
    let ep = parse_iso_to_epoch(iso)?;
    let dt = to_shanghai_dt(ep)?;
    let mut h = dt.hour() as f64 + (dt.minute() as f64) / 60.0 + (dt.second() as f64) / 3600.0;
    if h < 14.0 {
        h += 24.0;
    }
    Some(h)
}

/// HKWorkoutActivityType label matching cf/web/src/charts/workout.ts.
pub fn workout_label(activity_type: i64) -> String {
    match activity_type {
        1 => "美式橄榄球",
        2 => "射箭",
        4 => "羽毛球",
        5 => "棒球",
        6 => "篮球",
        8 => "拳击",
        9 => "攀岩",
        11 => "交叉训练",
        13 => "骑行",
        14 => "舞蹈",
        16 => "椭圆机",
        20 => "功能性力量训练",
        21 => "高尔夫",
        24 => "徒步",
        29 => "身心训练",
        30 => "混合代谢有氧训练",
        33 => "准备与恢复",
        35 => "划船",
        37 => "跑步",
        41 => "足球",
        44 => "爬楼机",
        46 => "游泳",
        47 => "乒乓球",
        48 => "网球",
        50 => "传统力量训练",
        52 => "步行",
        57 => "瑜伽",
        59 => "核心训练",
        60 => "越野滑雪",
        61 => "高山滑雪",
        62 => "柔韧性训练",
        63 => "HIIT",
        64 => "跳绳",
        66 => "普拉提",
        67 => "单板滑雪",
        68 => "爬楼梯",
        73 => "混合有氧训练",
        79 => "匹克球",
        80 => "整理放松",
        82 => "铁人三项",
        3000 => "其他训练",
        other => return format!("训练({other})"),
    }
    .to_string()
}

/// Deduplicate overlapping dual-recorded workouts (e.g. Life Fitness + Huawei Health).
pub fn deduplicate_workouts(workouts: &[WorkoutRow]) -> Vec<WorkoutRow> {
    let mut sorted = workouts.to_vec();
    sorted.sort_by(|a, b| a.start_ts.total_cmp(&b.start_ts));
    let mut out: Vec<WorkoutRow> = Vec::new();
    for w in sorted {
        if let Some(last) = out.last_mut() {
            if w.start_ts < last.end_ts - 300.0 {
                if w.duration_s > last.duration_s {
                    *last = w;
                }
                continue;
            }
        }
        out.push(w);
    }
    out
}

/// Find records overlapping `[t_start, t_end]` (epoch seconds).
pub fn records_overlapping(records: &[RecordRow], t_start: f64, t_end: f64) -> Vec<&RecordRow> {
    let mut matched: Vec<&RecordRow> = records
        .iter()
        .filter(|r| {
            let Some(r0) = parse_iso_to_epoch(&r.t0) else {
                return false;
            };
            let Some(r1) = parse_iso_to_epoch(&r.t_end) else {
                return false;
            };
            r0 < t_end && r1 > t_start
        })
        .collect();
    matched.sort_by(|a, b| a.t0.cmp(&b.t0));
    matched
}

#[derive(Debug, Clone, Serialize)]
pub struct SleepSummaryStats {
    pub total_nights: usize,
    pub complete_nights: usize,
    pub partial_nights: usize,
    pub partial_dates: Vec<String>,
    pub onset_median: Option<String>,
    pub wake_median: Option<String>,
    pub midpoint_median: Option<String>,
    pub tst_min: Option<DistStats>,
    pub deep_pct_median: Option<f64>,
    pub core_pct_median: Option<f64>,
    pub rem_pct_median: Option<f64>,
    pub waso_min_median: Option<f64>,
    pub pct_ge_7h: Option<f64>,
    pub pct_lt_6h: Option<f64>,
    pub weekday: Option<SleepGroupSummary>,
    pub weekend: Option<SleepGroupSummary>,
    pub bedtime_buckets: Vec<BedtimeBucketSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SleepGroupSummary {
    pub n: usize,
    pub onset_median: Option<String>,
    pub wake_median: Option<String>,
    pub midpoint_median: Option<String>,
    pub tst_hours_median: Option<f64>,
    pub tst_hours_mean: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BedtimeBucketSummary {
    pub bucket: String,
    pub n: usize,
    pub tst_hours_median: Option<f64>,
    pub tst_hours_mean: Option<f64>,
    pub tst_hours_max: Option<f64>,
    pub wake_median: Option<String>,
}

pub fn summarize_sleep(nights: &[SleepNight]) -> SleepSummaryStats {
    let mut complete = Vec::new();
    let mut partial_dates = Vec::new();
    for s in nights {
        if s.tst_min.unwrap_or(0) >= 180 {
            complete.push(s);
        } else {
            partial_dates.push(s.night.clone());
        }
    }

    let onsets: Vec<f64> = complete
        .iter()
        .filter_map(|s| s.sleep_start.as_deref().and_then(shifted_local_hour))
        .collect();
    let wakes: Vec<f64> = complete
        .iter()
        .filter_map(|s| s.sleep_end.as_deref().and_then(shifted_local_hour))
        .collect();
    let mids: Vec<f64> = complete
        .iter()
        .filter_map(|s| {
            let a = shifted_local_hour(s.sleep_start.as_deref()?)?;
            let mut b = shifted_local_hour(s.sleep_end.as_deref()?)?;
            if b < a {
                b += 24.0;
            }
            Some((a + b) / 2.0)
        })
        .collect();
    let tsts: Vec<f64> = complete
        .iter()
        .filter_map(|s| s.tst_min.map(|m| m as f64))
        .collect();
    let deep_pcts: Vec<f64> = complete
        .iter()
        .filter_map(|s| {
            let t = s.tst_min.filter(|&m| m > 0)? as f64;
            if !s.staged {
                return None;
            }
            Some(100.0 * (s.deep_min.unwrap_or(0) as f64) / t)
        })
        .collect();
    let core_pcts: Vec<f64> = complete
        .iter()
        .filter_map(|s| {
            let t = s.tst_min.filter(|&m| m > 0)? as f64;
            if !s.staged {
                return None;
            }
            Some(100.0 * (s.core_min.unwrap_or(0) as f64) / t)
        })
        .collect();
    let rem_pcts: Vec<f64> = complete
        .iter()
        .filter_map(|s| {
            let t = s.tst_min.filter(|&m| m > 0)? as f64;
            if !s.staged {
                return None;
            }
            Some(100.0 * (s.rem_min.unwrap_or(0) as f64) / t)
        })
        .collect();
    let wasos: Vec<f64> = complete
        .iter()
        .filter_map(|s| s.waso_min.map(|m| m as f64))
        .collect();

    let n_c = complete.len();
    let pct_ge_7h = if n_c > 0 {
        let cnt = complete
            .iter()
            .filter(|s| s.tst_min.unwrap_or(0) >= 420)
            .count();
        Some(round_val(100.0 * cnt as f64 / n_c as f64, 1))
    } else {
        None
    };
    let pct_lt_6h = if n_c > 0 {
        let cnt = complete
            .iter()
            .filter(|s| s.tst_min.unwrap_or(0) < 360)
            .count();
        Some(round_val(100.0 * cnt as f64 / n_c as f64, 1))
    } else {
        None
    };

    let group_summary = |items: &[&SleepNight]| -> Option<SleepGroupSummary> {
        if items.is_empty() {
            return None;
        }
        let o: Vec<f64> = items
            .iter()
            .filter_map(|s| s.sleep_start.as_deref().and_then(shifted_local_hour))
            .collect();
        let w: Vec<f64> = items
            .iter()
            .filter_map(|s| s.sleep_end.as_deref().and_then(shifted_local_hour))
            .collect();
        let m: Vec<f64> = items
            .iter()
            .filter_map(|s| {
                let a = shifted_local_hour(s.sleep_start.as_deref()?)?;
                let mut b = shifted_local_hour(s.sleep_end.as_deref()?)?;
                if b < a {
                    b += 24.0;
                }
                Some((a + b) / 2.0)
            })
            .collect();
        let t: Vec<f64> = items
            .iter()
            .filter_map(|s| s.tst_min.map(|v| (v as f64) / 60.0))
            .collect();
        Some(SleepGroupSummary {
            n: items.len(),
            onset_median: median_f64(&o).map(format_hhmm_from_shifted_hours),
            wake_median: median_f64(&w).map(format_hhmm_from_shifted_hours),
            midpoint_median: median_f64(&m).map(format_hhmm_from_shifted_hours),
            tst_hours_median: round_opt(median_f64(&t), 2),
            tst_hours_mean: round_opt(mean_f64(&t), 2),
        })
    };

    let wd: Vec<&SleepNight> = complete
        .iter()
        .copied()
        .filter(|s| {
            NaiveDate::parse_from_str(&s.night, "%Y-%m-%d")
                .map(|d| d.weekday().num_days_from_monday() < 5)
                .unwrap_or(false)
        })
        .collect();
    let we: Vec<&SleepNight> = complete
        .iter()
        .copied()
        .filter(|s| {
            NaiveDate::parse_from_str(&s.night, "%Y-%m-%d")
                .map(|d| d.weekday().num_days_from_monday() >= 5)
                .unwrap_or(false)
        })
        .collect();

    let bucket_defs: [(&str, f64, f64); 4] = [
        ("<01:30", 14.0, 25.5),
        ("01:30-02:15", 25.5, 26.25),
        ("02:15-03:00", 26.25, 27.0),
        (">=03:00", 27.0, 40.0),
    ];
    let mut bedtime_buckets = Vec::new();
    for (label, lo, hi) in bucket_defs {
        let items: Vec<&SleepNight> = complete
            .iter()
            .copied()
            .filter(|s| {
                s.sleep_start
                    .as_deref()
                    .and_then(shifted_local_hour)
                    .is_some_and(|h| h >= lo && h < hi)
            })
            .collect();
        let t: Vec<f64> = items
            .iter()
            .filter_map(|s| s.tst_min.map(|v| (v as f64) / 60.0))
            .collect();
        let w: Vec<f64> = items
            .iter()
            .filter_map(|s| s.sleep_end.as_deref().and_then(shifted_local_hour))
            .collect();
        let max_t = t.iter().copied().reduce(f64::max);
        bedtime_buckets.push(BedtimeBucketSummary {
            bucket: label.to_string(),
            n: items.len(),
            tst_hours_median: round_opt(median_f64(&t), 2),
            tst_hours_mean: round_opt(mean_f64(&t), 2),
            tst_hours_max: round_opt(max_t, 2),
            wake_median: median_f64(&w).map(format_hhmm_from_shifted_hours),
        });
    }

    SleepSummaryStats {
        total_nights: nights.len(),
        complete_nights: complete.len(),
        partial_nights: partial_dates.len(),
        partial_dates,
        onset_median: median_f64(&onsets).map(format_hhmm_from_shifted_hours),
        wake_median: median_f64(&wakes).map(format_hhmm_from_shifted_hours),
        midpoint_median: median_f64(&mids).map(format_hhmm_from_shifted_hours),
        tst_min: compute_stats(&tsts),
        deep_pct_median: round_opt(median_f64(&deep_pcts), 1),
        core_pct_median: round_opt(median_f64(&core_pcts), 1),
        rem_pct_median: round_opt(median_f64(&rem_pcts), 1),
        waso_min_median: round_opt(median_f64(&wasos), 1),
        pct_ge_7h,
        pct_lt_6h,
        weekday: group_summary(&wd),
        weekend: group_summary(&we),
        bedtime_buckets,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TimeBlockSummary {
    pub time: String,
    pub hr_median: Option<f64>,
    pub hr_min: Option<f64>,
    pub hr_max: Option<f64>,
    pub rmssd_median: Option<f64>,
    pub dfa_a1_median: Option<f64>,
    pub lf_hf_median: Option<f64>,
    pub hf_nu_median: Option<f64>,
    pub active_min: usize,
    pub ectopic_count: i64,
    pub n_min: usize,
}

pub fn build_time_blocks(
    hr1: &[Hr1Min],
    hrv5: &[Hrv5Min],
    hourly: &[HourlyRow],
    bucket_minutes: u32,
) -> Vec<TimeBlockSummary> {
    let mut hr_map: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut act_map: BTreeMap<i64, usize> = BTreeMap::new();
    let mut rm_map: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut dfa_map: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut lfhf_map: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut hfnu_map: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut ect_map: BTreeMap<i64, i64> = BTreeMap::new();

    let step = (bucket_minutes.max(1) as i64) * 60;
    let bucket_key = |ts_sec: f64| -> i64 {
        let s = ts_sec.floor() as i64;
        // Align in +08:00 local time
        let local = s + crate::output::SHANGHAI_OFFSET_SEC as i64;
        let b = local.div_euclid(step) * step;
        b - crate::output::SHANGHAI_OFFSET_SEC as i64
    };

    for r in hr1 {
        let Some(hr) = r.mean_hr else { continue };
        let k = bucket_key(r.ts_sec);
        hr_map.entry(k).or_default().push(hr);
        if hr > 100.0 {
            *act_map.entry(k).or_insert(0) += 1;
        }
    }
    for r in hrv5 {
        if !r.usable {
            continue;
        }
        let k = bucket_key(r.ts_sec);
        if let Some(v) = r.rmssd {
            rm_map.entry(k).or_default().push(v);
        }
        if let Some(v) = r.dfa_a1 {
            dfa_map.entry(k).or_default().push(v);
        }
        if let Some(v) = r.lf_hf {
            lfhf_map.entry(k).or_default().push(v);
        }
        if let Some(v) = r.hf_nu {
            hfnu_map.entry(k).or_default().push(v);
        }
    }
    if bucket_minutes >= 60 {
        for r in hourly {
            let k = bucket_key(r.ts_sec);
            *ect_map.entry(k).or_insert(0) += r.ectopic_count;
        }
    }

    let mut out = Vec::new();
    for (k, hrs) in hr_map {
        let label = to_shanghai_dt(k as f64)
            .map(|dt| dt.format("%m-%d %H:%M").to_string())
            .unwrap_or_else(|| k.to_string());
        let mn = hrs.iter().copied().reduce(f64::min);
        let mx = hrs.iter().copied().reduce(f64::max);
        out.push(TimeBlockSummary {
            time: label,
            hr_median: round_opt(median_f64(&hrs), 1),
            hr_min: round_opt(mn, 1),
            hr_max: round_opt(mx, 1),
            rmssd_median: round_opt(rm_map.get(&k).and_then(|v| median_f64(v)), 1),
            dfa_a1_median: round_opt(dfa_map.get(&k).and_then(|v| median_f64(v)), 2),
            lf_hf_median: round_opt(lfhf_map.get(&k).and_then(|v| median_f64(v)), 2),
            hf_nu_median: round_opt(hfnu_map.get(&k).and_then(|v| median_f64(v)), 1),
            active_min: *act_map.get(&k).unwrap_or(&0),
            ectopic_count: *ect_map.get(&k).unwrap_or(&0),
            n_min: hrs.len(),
        });
    }
    out
}

#[derive(Debug, Clone, Serialize)]
pub struct ElevatedBout {
    pub start: String,
    pub end: String,
    pub minutes: usize,
    pub mean_hr: f64,
    pub median_hr: f64,
    pub peak_1m_hr: f64,
    pub peak_p95_hr: Option<f64>,
    pub spread_median: Option<f64>,
    pub sqi_median: Option<f64>,
}

pub fn detect_elevated_bouts(hr1: &[Hr1Min], threshold_bpm: f64) -> Vec<ElevatedBout> {
    let mut bouts: Vec<Vec<&Hr1Min>> = Vec::new();
    let mut cur: Vec<&Hr1Min> = Vec::new();
    for r in hr1 {
        if r.mean_hr.is_some_and(|h| h >= threshold_bpm) {
            if let Some(last) = cur.last() {
                if r.ts_sec - last.ts_sec <= 180.0 {
                    cur.push(r);
                    continue;
                }
            }
            if cur.len() >= 2 {
                bouts.push(cur);
            }
            cur = vec![r];
        }
    }
    if cur.len() >= 2 {
        bouts.push(cur);
    }

    bouts
        .into_iter()
        .map(|b| {
            let hrs: Vec<f64> = b.iter().filter_map(|x| x.mean_hr).collect();
            let p95s: Vec<f64> = b
                .iter()
                .filter_map(|x| x.hr_p95.or(x.max_hr))
                .collect();
            let spreads: Vec<f64> = b
                .iter()
                .filter_map(|x| Some(x.hr_p95? - x.hr_p05?))
                .collect();
            let sqis: Vec<f64> = b.iter().filter_map(|x| x.mean_sqi).collect();
            let start = to_shanghai_dt(b.first().unwrap().ts_sec)
                .map(|dt| dt.format("%H:%M").to_string())
                .unwrap_or_default();
            let end = to_shanghai_dt(b.last().unwrap().ts_sec)
                .map(|dt| dt.format("%H:%M").to_string())
                .unwrap_or_default();
            ElevatedBout {
                start,
                end,
                minutes: b.len(),
                mean_hr: round_val(mean_f64(&hrs).unwrap_or(0.0), 1),
                median_hr: round_val(median_f64(&hrs).unwrap_or(0.0), 1),
                peak_1m_hr: round_val(hrs.iter().copied().reduce(f64::max).unwrap_or(0.0), 1),
                peak_p95_hr: round_opt(p95s.iter().copied().reduce(f64::max), 1),
                spread_median: round_opt(median_f64(&spreads), 1),
                sqi_median: round_opt(median_f64(&sqis), 3),
            }
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkoutHrAnalysis {
    pub date: String,
    pub start: String,
    pub end: String,
    pub activity_type: i64,
    pub label: String,
    pub duration_min: f64,
    pub source_name: Option<String>,
    pub ecg_matched_min: usize,
    pub mean_hr: Option<f64>,
    pub median_hr: Option<f64>,
    pub peak_1m_hr: Option<f64>,
    pub peak_p95_hr: Option<f64>,
    pub zones_min: Option<HrZones>,
    pub end_3m_hr: Option<f64>,
    pub post_1_to_5m_hr: Vec<f64>,
    pub hrr_1m: Option<f64>,
    pub post_30m_hr: Option<f64>,
    pub post_1h_hr: Option<f64>,
    pub post_2h_hr: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HrZones {
    pub lt_115: usize,
    pub z_115_135: usize,
    pub z_135_155: usize,
    pub z_155_170: usize,
    pub ge_170: usize,
}

pub fn analyze_workout_hr(w: &WorkoutRow, hr1: &[Hr1Min]) -> WorkoutHrAnalysis {
    let dt0 = to_shanghai_dt(w.start_ts);
    let dt1 = to_shanghai_dt(w.end_ts);
    let date = dt0
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default();
    let start = dt0.map(|d| d.format("%H:%M").to_string()).unwrap_or_default();
    let end = dt1.map(|d| d.format("%H:%M").to_string()).unwrap_or_default();

    let matched: Vec<&Hr1Min> = hr1
        .iter()
        .filter(|r| r.ts_sec >= w.start_ts && r.ts_sec <= w.end_ts && r.mean_hr.is_some())
        .collect();
    let hrs: Vec<f64> = matched.iter().filter_map(|r| r.mean_hr).collect();
    let p95s: Vec<f64> = matched
        .iter()
        .filter_map(|r| r.hr_p95.or(r.max_hr))
        .collect();

    let zones_min = if !hrs.is_empty() {
        Some(HrZones {
            lt_115: hrs.iter().filter(|&&h| h < 115.0).count(),
            z_115_135: hrs.iter().filter(|&&h| (115.0..135.0).contains(&h)).count(),
            z_135_155: hrs.iter().filter(|&&h| (135.0..155.0).contains(&h)).count(),
            z_155_170: hrs.iter().filter(|&&h| (155.0..170.0).contains(&h)).count(),
            ge_170: hrs.iter().filter(|&&h| h >= 170.0).count(),
        })
    } else {
        None
    };

    let end_3m_hr = if hrs.len() >= 3 {
        mean_f64(&hrs[hrs.len() - 3..])
    } else {
        hrs.last().copied()
    };
    let post_5m: Vec<f64> = hr1
        .iter()
        .filter(|r| r.ts_sec > w.end_ts && r.ts_sec <= w.end_ts + 300.0)
        .filter_map(|r| r.mean_hr)
        .map(|v| round_val(v, 1))
        .collect();
    let hrr_1m = match (end_3m_hr, post_5m.first()) {
        (Some(e), Some(&p1)) => Some(round_val(e - p1, 1)),
        _ => None,
    };
    let post_30m: Vec<f64> = hr1
        .iter()
        .filter(|r| r.ts_sec >= w.end_ts + 900.0 && r.ts_sec <= w.end_ts + 2700.0)
        .filter_map(|r| r.mean_hr)
        .collect();
    let post_1h: Vec<f64> = hr1
        .iter()
        .filter(|r| r.ts_sec >= w.end_ts + 2700.0 && r.ts_sec <= w.end_ts + 5400.0)
        .filter_map(|r| r.mean_hr)
        .collect();
    let post_2h: Vec<f64> = hr1
        .iter()
        .filter(|r| r.ts_sec >= w.end_ts + 5400.0 && r.ts_sec <= w.end_ts + 9000.0)
        .filter_map(|r| r.mean_hr)
        .collect();

    WorkoutHrAnalysis {
        date,
        start,
        end,
        activity_type: w.activity_type,
        label: workout_label(w.activity_type),
        duration_min: round_val(w.duration_s / 60.0, 1),
        source_name: w.source_name.clone(),
        ecg_matched_min: matched.len(),
        mean_hr: round_opt(mean_f64(&hrs), 1),
        median_hr: round_opt(median_f64(&hrs), 1),
        peak_1m_hr: round_opt(hrs.iter().copied().reduce(f64::max), 1),
        peak_p95_hr: round_opt(p95s.iter().copied().reduce(f64::max), 1),
        zones_min,
        end_3m_hr: round_opt(end_3m_hr, 1),
        post_1_to_5m_hr: post_5m,
        hrr_1m,
        post_30m_hr: round_opt(median_f64(&post_30m), 1),
        post_1h_hr: round_opt(median_f64(&post_1h), 1),
        post_2h_hr: round_opt(median_f64(&post_2h), 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_computes_median_and_iqr() {
        let s = compute_stats(&[10.0, 20.0, 30.0, 40.0, 50.0]).unwrap();
        assert_eq!(s.n, 5);
        assert_eq!(s.median, 30.0);
        assert_eq!(s.p25, 20.0);
        assert_eq!(s.p75, 40.0);
    }

    #[test]
    fn deduplicates_dual_recorded_gym_workouts() {
        let w1 = WorkoutRow {
            uuid: "a".into(),
            start_ts: 1000.0,
            end_ts: 2800.0,
            activity_type: 37,
            duration_s: 1800.0,
            source: "lifefitness".into(),
            source_name: Some("Life Fitness".into()),
            captured_at: 0,
            synced_at: 0,
        };
        let w2 = WorkoutRow {
            uuid: "b".into(),
            start_ts: 1120.0,
            end_ts: 2800.0,
            activity_type: 52,
            duration_s: 1680.0,
            source: "huawei".into(),
            source_name: Some("华为运动健康".into()),
            captured_at: 0,
            synced_at: 0,
        };
        let dedup = deduplicate_workouts(&[w1, w2]);
        assert_eq!(dedup.len(), 1);
        assert_eq!(dedup[0].uuid, "a");
    }
}
