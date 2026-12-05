//! L2 `daily`（按本地日历日、跨记录）——浏览器/Rust 是运行时 source of truth。
//!
//! 输入是**与目标本地日相交的所有记录的全量 events**（不是只截当天 00:00–24:00），
//! 这样每条记录的 5 min 窗、1 min 桶在日边界处仍然完整；日级指标再按 R 峰的本地日
//! 过滤。口径参考 `nk2/pipeline/build_daily.py`（只做对拍，不参与运行时）。
//!
//! 所有数组都是“拍”对齐；`rr_ms` 末拍允许 NaN。

use crate::daily_support;
use crate::metrics;
use crate::types::{civil_from_days, days_from_civil, Beat, Beats, DAY_MS, TZ_OFFSET_MS};

pub const FORMULA_VERSION: &str = "daily-rus1.0";

const MIN_HOURS_CIRCADIAN: f64 = 18.0;
const DIP_NORMAL_PCT: f64 = 10.0;
const DIP_MAX_DAY_HR_GT100_PCT: f64 = 25.0;
const REST_MIN_NN: i64 = 100;
const REST_HR_REF_Q: f64 = 25.0;
const REST_HR_MARGIN: f64 = 12.0;
const REST_HR_ABS_MAX: f64 = 100.0;
const REST_HR_FALLBACK: f64 = 100.0;
const REST_HR_MIN_DAYS: usize = 3;

#[derive(Clone, Debug, Default)]
pub struct DailyRow {
    pub day_ts: String,
    pub n_records: i64,
    pub primary_record_id: String,
    pub records: String,
    pub t0_local: String,
    pub t_end_local: String,
    pub span_h: Option<f64>,
    pub coverage_min: i64,
    pub coverage_pct: Option<f64>,
    pub n_beats: i64,
    pub n_nn: i64,
    pub nn_pct: Option<f64>,
    pub mean_sqi: Option<f64>,
    pub artifact_frac: Option<f64>,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub p05_hr: Option<f64>,
    pub p95_hr: Option<f64>,
    pub gap_max_s: Option<f64>,
    pub n_gap_gt60s: i64,
    pub n_gap_gt5min: i64,
    pub sdnn: Option<f64>,
    pub rmssd: Option<f64>,
    pub pnn50: Option<f64>,
    pub mean_nn: Option<f64>,
    pub hti: Option<f64>,
    pub tinn: Option<f64>,
    pub sd1: Option<f64>,
    pub sd2: Option<f64>,
    pub sd1_sd2: Option<f64>,
    pub poincare_ellipse_area: Option<f64>,
    pub dfa_a1: Option<f64>,
    pub dfa_a2: Option<f64>,
    pub dc_ms: Option<f64>,
    pub ac_ms: Option<f64>,
    pub prsa_n_anchor: i64,
    pub night_hr_clock: Option<f64>,
    pub day_hr_clock: Option<f64>,
    pub hr_dip_pct: Option<f64>,
    pub hr_dip_normal: i64,
    pub night_beats: i64,
    pub day_beats: i64,
    pub day_hr_gt100_pct: Option<f64>,
    pub hr_dip_reliable: i64,
    pub cos_mesor_bpm: Option<f64>,
    pub cos_amp_bpm: Option<f64>,
    pub cos_peak_hour: Option<f64>,
    pub cos_r2: Option<f64>,
    pub cos_n_hours: i64,
    pub circadian_ok: i64,
    pub n_hrv_windows: i64,
    pub usable_frac: Option<f64>,
    pub rsp_bpm_median: Option<f64>,
    pub rsp_hours: i64,
    pub pause_gt2s: i64,
    pub pause_gt3s: i64,
    pub ectopic_count: i64,
    pub tachy_hours: i64,
    pub rest_win_n: i64,
    pub rest_frac: Option<f64>,
    pub rest_hr_gate: Option<f64>,
    pub rest_hr_ref: Option<f64>,
    pub rest_hr: Option<f64>,
    pub rest_rmssd: Option<f64>,
    pub rest_sdnn: Option<f64>,
    pub rest_dfa_a1: Option<f64>,
    pub rest_dc_ms: Option<f64>,
    pub rest_ac_ms: Option<f64>,
    pub resting_hr: Option<f64>,
    pub active_min: i64,
    pub n_vpcs: i64,
    pub to_pct: Option<f64>,
    pub ts_ms_per_beat: Option<f64>,
    pub tt: Option<f64>,
    pub hrt_class: Option<f64>,
    pub hrt_usable: i64,
    pub couplets: i64,
    pub triplets: i64,
    pub nsvt: Option<i64>,
    pub bigeminy_runs: i64,
    pub pvc_burden_pct: Option<f64>,
    pub pac_burden_pct: Option<f64>,
    pub rr_gt2s_count: i64,
    pub rr_gt3s_count: i64,
    pub missed_beat_suspect_count: i64,
    pub pause_candidate_gt2s: i64,
    pub sdann_n_segments: i64,
    pub sdann: Option<f64>,
    pub sdnn_index: Option<f64>,
    pub formula_version: String,
    // daily_extra
    pub tp_ms2: Option<f64>,
    pub ulf_ms2: Option<f64>,
    pub vlf_ms2: Option<f64>,
    pub lf_ms2: Option<f64>,
    pub hf_ms2: Option<f64>,
    pub lf_nu: Option<f64>,
    pub hf_nu: Option<f64>,
    pub lf_hf: Option<f64>,
    pub f_slope: Option<f64>,
    pub sampen: Option<f64>,
    pub pip: Option<f64>,
    pub ials: Option<f64>,
    pub pss: Option<f64>,
    pub pas: Option<f64>,
    pub dr2: Option<i64>,
    pub dr4: Option<i64>,
    pub dr8: Option<i64>,
}

pub struct DailyInput<'a> {
    pub day: &'a str,
    pub rids: &'a str,
    pub t_ms: &'a [f64],
    pub rr_ms: &'a [f64],
    pub is_nn: &'a [u8],
    pub quality: &'a [f32],
    pub ectopic: &'a [u8],
    pub missed: &'a [u8],
    pub record_idx: &'a [u16],
    pub hourly_t_ms: &'a [f64],
    pub hourly_rsp: &'a [f32],
    pub hourly_pause2: &'a [i32],
    pub hourly_pause3: &'a [i32],
    pub hourly_ectopic: &'a [i32],
    pub hourly_tachy: &'a [f32],
    pub hr1_ms: &'a [f64],
    pub hr1_hr: &'a [f32],
}

fn day_unix_ms(day: &str) -> Option<i64> {
    let b = day.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i32 = day[0..4].parse().ok()?;
    let m: u32 = day[5..7].parse().ok()?;
    let d: u32 = day[8..10].parse().ok()?;
    Some(days_from_civil(y, m, d) * DAY_MS - TZ_OFFSET_MS)
}

fn local_day_index(ms: f64) -> i64 {
    ((ms as i64) + TZ_OFFSET_MS).div_euclid(DAY_MS)
}

fn local_hour(ms: f64) -> i64 {
    ((ms as i64) + TZ_OFFSET_MS).rem_euclid(DAY_MS) / 3_600_000
}

fn local_iso(ms: f64) -> String {
    let local = ms as i64 + TZ_OFFSET_MS;
    let days = local.div_euclid(DAY_MS);
    let rem = local.rem_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(days);
    let secs = rem / 1000;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:06}+08:00",
        y,
        m,
        d,
        secs / 3600,
        (secs / 60) % 60,
        secs % 60,
        (rem % 1000) * 1000
    )
}

fn mean(x: &[f64]) -> Option<f64> {
    if x.is_empty() {
        None
    } else {
        Some(x.iter().sum::<f64>() / x.len() as f64)
    }
}

fn median(mut x: Vec<f64>) -> Option<f64> {
    if x.is_empty() {
        return None;
    }
    x.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = x.len();
    Some(if n % 2 == 1 {
        x[n / 2]
    } else {
        (x[n / 2 - 1] + x[n / 2]) / 2.0
    })
}

fn percentile(mut x: Vec<f64>, q: f64) -> Option<f64> {
    if x.is_empty() {
        return None;
    }
    x.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let pos = (x.len() - 1) as f64 * q / 100.0;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let w = pos - lo as f64;
    Some(x[lo] * (1.0 - w) + x[hi] * w)
}

fn std_ddof1(x: &[f64]) -> Option<f64> {
    if x.len() < 2 {
        return None;
    }
    let m = mean(x)?;
    let ss: f64 = x.iter().map(|v| (v - m) * (v - m)).sum();
    Some((ss / (x.len() - 1) as f64).sqrt())
}

fn hr_of(rr: &[f64]) -> Vec<f64> {
    rr.iter()
        .filter(|v| v.is_finite() && **v > 0.0)
        .map(|v| 60_000.0 / v)
        .collect()
}

fn personal_gate(hr1_ms: &[f64], hr1_hr: &[f32]) -> (f64, Option<f64>) {
    let vals: Vec<f64> = hr1_hr
        .iter()
        .map(|v| *v as f64)
        .filter(|v| v.is_finite())
        .collect();
    if vals.len() < 500 {
        return (REST_HR_FALLBACK, None);
    }
    let mut days: Vec<i64> = hr1_ms
        .iter()
        .map(|t| local_day_index(*t))
        .collect::<Vec<_>>();
    days.sort_unstable();
    days.dedup();
    if days.len() < REST_HR_MIN_DAYS {
        return (REST_HR_FALLBACK, None);
    }
    let refv = percentile(vals, REST_HR_REF_Q).unwrap_or(REST_HR_FALLBACK);
    ((REST_HR_ABS_MAX).min(refv + REST_HR_MARGIN), Some(refv))
}

fn sdann(rr: &[f64], nn: &[bool], ts_ms: &[f64]) -> (i64, Option<f64>, Option<f64>) {
    use std::collections::BTreeMap;
    let mut groups: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    for i in 0..rr.len().min(nn.len()).min(ts_ms.len()) {
        let key = (ts_ms[i] as i64).div_euclid(300_000);
        if nn[i] && rr[i].is_finite() {
            groups.entry(key).or_default().push(rr[i]);
        }
    }
    let mut means = Vec::new();
    let mut sds = Vec::new();
    for v in groups.values() {
        if v.len() >= 30 {
            if let Some(m) = mean(v) {
                means.push(m);
            }
            if let Some(s) = std_ddof1(v) {
                sds.push(s);
            }
        }
    }
    let n = means.len() as i64;
    if means.len() >= 2 {
        (
            n,
            std_ddof1(&means),
            if sds.is_empty() { None } else { mean(&sds) },
        )
    } else {
        (n, None, None)
    }
}

fn solve3(a: [[f64; 3]; 3], b: [f64; 3]) -> Option<[f64; 3]> {
    let mut m = [[0.0f64; 4]; 3];
    for i in 0..3 {
        for j in 0..3 {
            m[i][j] = a[i][j];
        }
        m[i][3] = b[i];
    }
    for col in 0..3 {
        let mut piv = col;
        for r in col + 1..3 {
            if m[r][col].abs() > m[piv][col].abs() {
                piv = r;
            }
        }
        if m[piv][col].abs() < 1e-12 {
            return None;
        }
        m.swap(col, piv);
        let d = m[col][col];
        for j in col..4 {
            m[col][j] /= d;
        }
        for r in 0..3 {
            if r == col {
                continue;
            }
            let f = m[r][col];
            for j in col..4 {
                m[r][j] -= f * m[col][j];
            }
        }
    }
    Some([m[0][3], m[1][3], m[2][3]])
}

fn circadian_and_cosinor(
    rr: &[f64],
    nn: &[bool],
    ts_ms: &[f64],
    span_h: f64,
    coverage_min: i64,
) -> (
    Option<f64>,
    Option<f64>,
    Option<f64>,
    i64,
    i64,
    Option<f64>,
    i64,
    i64,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    i64,
) {
    // 返回 night_hr, day_hr, dip, night_beats, day_beats, day_gt100, dip_normal, reliable,
    //       mesor, amp, peak_hour, r2, cos_n_hours
    let mut night = Vec::new();
    let mut day = Vec::new();
    let mut hours: Vec<Vec<f64>> = vec![Vec::new(); 24];
    for i in 0..rr.len().min(nn.len()).min(ts_ms.len()) {
        if !nn[i] || !rr[i].is_finite() || rr[i] <= 0.0 {
            continue;
        }
        let hr = 60_000.0 / rr[i];
        let h = local_hour(ts_ms[i]);
        if (0..6).contains(&h) {
            night.push(hr);
        }
        if (8..20).contains(&h) {
            day.push(hr);
        }
        if (0..24).contains(&h) {
            hours[h as usize].push(hr);
        }
    }
    let night_hr = if night.len() >= 60 {
        mean(&night)
    } else {
        None
    };
    let day_hr = if day.len() >= 60 { mean(&day) } else { None };
    let day_gt100 = if day.len() >= 60 {
        Some(100.0 * day.iter().filter(|&&v| v > 100.0).count() as f64 / day.len() as f64)
    } else {
        None
    };
    let (mut dip, mut dip_normal, mut reliable) = (None, 0, 0);
    if let (Some(n), Some(d)) = (night_hr, day_hr) {
        if d > 0.0 {
            let v = 100.0 * (d - n) / d;
            reliable = (day_gt100.unwrap_or(100.0) <= DIP_MAX_DAY_HR_GT100_PCT) as i64;
            if reliable == 1 {
                dip = Some(v);
                dip_normal = (v >= DIP_NORMAL_PCT) as i64;
            }
        }
    }

    let (mut mesor, mut amp, mut peak, mut r2, mut cos_n) = (None, None, None, None, 0i64);
    if span_h >= MIN_HOURS_CIRCADIAN && coverage_min as f64 / 60.0 >= MIN_HOURS_CIRCADIAN {
        let mut hs = Vec::new();
        let mut ys = Vec::new();
        for (h, vals) in hours.iter().enumerate() {
            if vals.len() >= 60 {
                hs.push(h as f64);
                ys.push(vals.iter().sum::<f64>() / vals.len() as f64);
            }
        }
        cos_n = hs.len() as i64;
        if hs.len() >= MIN_HOURS_CIRCADIAN as usize {
            let w = 2.0 * std::f64::consts::PI / 24.0;
            let mut a = [[0.0f64; 3]; 3];
            let mut b = [0.0f64; 3];
            for (i, &h) in hs.iter().enumerate() {
                let c = (w * h).cos();
                let s = (w * h).sin();
                let x = [1.0, c, s];
                for r in 0..3 {
                    for q in 0..3 {
                        a[r][q] += x[r] * x[q];
                    }
                    b[r] += x[r] * ys[i];
                }
            }
            if let Some(coef) = solve3(a, b) {
                let ybar = ys.iter().sum::<f64>() / ys.len() as f64;
                let mut ss_res = 0.0;
                let mut ss_tot = 0.0;
                for (i, &h) in hs.iter().enumerate() {
                    let c = (w * h).cos();
                    let s = (w * h).sin();
                    let pred = coef[0] + coef[1] * c + coef[2] * s;
                    ss_res += (ys[i] - pred) * (ys[i] - pred);
                    ss_tot += (ys[i] - ybar) * (ys[i] - ybar);
                }
                mesor = Some(coef[0]);
                amp = Some(coef[1].hypot(coef[2]));
                peak = Some((coef[2].atan2(coef[1]) / w).rem_euclid(24.0));
                r2 = Some(if ss_tot > 0.0 {
                    1.0 - ss_res / ss_tot
                } else {
                    f64::NAN
                })
                .filter(|v| v.is_finite());
            }
        }
    }
    (
        night_hr,
        day_hr,
        dip,
        night.len() as i64,
        day.len() as i64,
        day_gt100,
        dip_normal,
        reliable,
        mesor,
        amp,
        peak,
        r2,
        cos_n,
    )
}

pub fn compute(input: &DailyInput) -> DailyRow {
    let n = input
        .t_ms
        .len()
        .min(input.rr_ms.len())
        .min(input.is_nn.len())
        .min(input.quality.len())
        .min(input.ectopic.len())
        .min(input.missed.len())
        .min(input.record_idx.len());
    let day_ms = day_unix_ms(input.day).unwrap_or(0);
    let mut row = DailyRow {
        day_ts: format!("{}T00:00:00+08:00", input.day),
        formula_version: FORMULA_VERSION.to_string(),
        ..Default::default()
    };
    if n == 0 {
        row.n_gap_gt60s = 0;
        return row;
    }

    // 只保留目标本地日的拍（per-record 指标仍用全量）
    let mut day_idx: Vec<usize> = (0..n)
        .filter(|&i| local_day_index(input.t_ms[i]) == (day_ms + TZ_OFFSET_MS).div_euclid(DAY_MS))
        .collect();
    // 注意 day_ms 是本地零点 UTC 毫秒；local_day_index 返回本地日序号
    day_idx.sort_by_key(|&i| input.t_ms[i] as i64);
    if day_idx.is_empty() {
        return row;
    }

    // 记录表：按**当天**的拍数排序（Python 的 daily 口径，不是整条记录）。
    let rids: Vec<&str> = if input.rids.is_empty() {
        Vec::new()
    } else {
        input.rids.split('|').collect()
    };
    let mut counts: Vec<(u16, usize)> = Vec::new();
    for &i in &day_idx {
        let r = input.record_idx[i];
        if let Some(slot) = counts.iter_mut().find(|(k, _)| *k == r) {
            slot.1 += 1;
        } else {
            counts.push((r, 1));
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    row.n_records = counts.len() as i64;
    if let Some((r, _)) = counts.first() {
        row.primary_record_id = rids.get(*r as usize).copied().unwrap_or("").to_string();
    }
    row.records = counts
        .iter()
        .filter_map(|(r, _)| rids.get(*r as usize).copied())
        .collect::<Vec<_>>()
        .join("|");

    let t: Vec<f64> = day_idx.iter().map(|&i| input.t_ms[i]).collect();
    let rr_all: Vec<f64> = day_idx.iter().map(|&i| input.rr_ms[i]).collect();
    let nn_mask: Vec<bool> = day_idx.iter().map(|&i| input.is_nn[i] != 0).collect();
    let qual: Vec<f64> = day_idx.iter().map(|&i| input.quality[i] as f64).collect();
    let ect: Vec<u8> = day_idx.iter().map(|&i| input.ectopic[i]).collect();
    let miss: Vec<bool> = day_idx.iter().map(|&i| input.missed[i] != 0).collect();
    let ridx: Vec<u16> = day_idx.iter().map(|&i| input.record_idx[i]).collect();

    row.t0_local = local_iso(t[0]);
    row.t_end_local = local_iso(*t.last().unwrap());
    row.span_h = Some((t[t.len() - 1] - t[0]) / 3_600_000.0);
    row.n_beats = t.len() as i64;
    row.n_nn = nn_mask.iter().filter(|&&v| v).count() as i64;
    row.nn_pct = Some(100.0 * row.n_nn as f64 / row.n_beats as f64);
    row.mean_sqi = mean(&qual);
    row.artifact_frac = Some(1.0 - row.nn_pct.unwrap_or(0.0) / 100.0);

    let hr_all = hr_of(&rr_all);
    row.mean_hr = mean(&hr_all);
    row.min_hr = hr_all.iter().copied().reduce(f64::min);
    row.max_hr = hr_all.iter().copied().reduce(f64::max);
    row.p05_hr = percentile(hr_all.clone(), 5.0);
    row.p95_hr = percentile(hr_all.clone(), 95.0);

    // gaps
    let mut gaps = Vec::with_capacity(t.len().saturating_sub(1));
    for w in t.windows(2) {
        gaps.push((w[1] - w[0]) / 1000.0);
    }
    row.gap_max_s = gaps.iter().copied().reduce(f64::max);
    row.n_gap_gt60s = gaps.iter().filter(|&&v| v > 60.0).count() as i64;
    row.n_gap_gt5min = gaps.iter().filter(|&&v| v > 300.0).count() as i64;

    // per-record metrics（hr_1min / hrv_5min / hourly）
    let mut hr1_all: Vec<(f64, f64)> = Vec::new();
    let mut hrv_rows: Vec<metrics::Hrv5MinRow> = Vec::new();
    let mut by_rec: Vec<(u16, Vec<usize>)> = Vec::new();
    for (i, &r) in ridx.iter().enumerate() {
        if let Some(slot) = by_rec.iter_mut().find(|(k, _)| *k == r) {
            slot.1.push(i);
        } else {
            by_rec.push((r, vec![i]));
        }
    }
    for (_r, idxs) in &by_rec {
        let mut bs = Beats::default();
        for &i in idxs {
            let rr = rr_all[i];
            if !rr.is_finite() {
                continue;
            }
            bs.beats.push(Beat {
                peak_index: 0,
                peak_frac: 0.0,
                r_peak_ts_ms: t[i] as i64,
                rr_ms: rr as f32,
                is_nn: nn_mask[i],
                quality: qual[i] as f32,
                rr_ratio_local: 0.0,
                rr_local_median_ms: 0.0,
                artifact_suspect: false,
                missed_beat_suspect: miss[i],
                ..Default::default()
            });
        }
        let m = metrics::compute(&bs);
        for h in m.hr_1min {
            if local_day_index(h.ts_ms as f64) == (day_ms + TZ_OFFSET_MS).div_euclid(DAY_MS) {
                hr1_all.push((h.ts_ms as f64, h.mean_hr as f64));
            }
        }
        hrv_rows.extend(m.hrv_5min.into_iter().filter(|h| {
            local_day_index(h.ts_ms as f64) == (day_ms + TZ_OFFSET_MS).div_euclid(DAY_MS)
        }));
    }
    hr1_all.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    row.coverage_min = hr1_all.len() as i64;
    row.coverage_pct = Some(100.0 * row.coverage_min as f64 / 1440.0);
    row.n_hrv_windows = hrv_rows.len() as i64;
    row.usable_frac = if hrv_rows.is_empty() {
        None
    } else {
        Some(hrv_rows.iter().filter(|h| h.usable).count() as f64 / hrv_rows.len() as f64)
    };

    // 日级 HRV（当天合并 NN）
    let nn: Vec<f64> = rr_all
        .iter()
        .zip(&nn_mask)
        .filter(|(v, &m)| m && v.is_finite())
        .map(|(v, _)| *v)
        .collect();
    let mut prsa_n = 0i64;
    if nn.len() >= 10 {
        let td = metrics::time_domain(&nn);
        row.sdnn = td.sdnn;
        row.rmssd = td.rmssd;
        row.pnn50 = td.pnn50;
        row.mean_nn = td.mean_rr;
        row.hti = metrics::hrv_triangular_index(&nn);
        if nn.len() >= 200 {
            row.tinn = metrics::tinn(&nn);
        }
        let pc = metrics::poincare(&nn);
        row.sd1 = pc.sd1;
        row.sd2 = pc.sd2;
        row.sd1_sd2 = pc.sd1_sd2;
        row.poincare_ellipse_area = pc.area;
        let (a1, a2) = metrics::dfa(&nn);
        row.dfa_a1 = a1;
        row.dfa_a2 = a2;
    }
    if rr_all.len() >= 2 * metrics::PRSA_L + 5 {
        let (cd, n_anchor) = metrics::prsa(&rr_all, &nn_mask, true);
        let (ca, _) = metrics::prsa(&rr_all, &nn_mask, false);
        if let (Some(cd), Some(ca)) = (cd, ca) {
            row.dc_ms = Some(metrics::dc_from_curve(&cd));
            row.ac_ms = Some(metrics::ac_from_curve(&ca));
            prsa_n = n_anchor as i64;
        }
    }
    row.prsa_n_anchor = prsa_n;
    row.update_day_extras(&nn);

    let (s_n, s_val, s_idx) = sdann(&rr_all, &nn_mask, &t);
    row.sdann_n_segments = s_n;
    row.sdann = s_val;
    row.sdnn_index = s_idx;

    // 昼夜 + cosinor
    let (night, day, dip, nb, db, gt100, dip_normal, reliable, mesor, amp, peak, r2, cos_n) =
        circadian_and_cosinor(
            &rr_all,
            &nn_mask,
            &t,
            row.span_h.unwrap_or(0.0),
            row.coverage_min,
        );
    row.night_hr_clock = night;
    row.day_hr_clock = day;
    row.hr_dip_pct = dip;
    row.hr_dip_normal = dip_normal;
    row.night_beats = nb;
    row.day_beats = db;
    row.day_hr_gt100_pct = gt100;
    row.hr_dip_reliable = reliable;
    row.cos_mesor_bpm = mesor;
    row.cos_amp_bpm = amp;
    row.cos_peak_hour = peak;
    row.cos_r2 = r2;
    row.cos_n_hours = cos_n;
    row.circadian_ok = (row.span_h.unwrap_or(0.0) >= MIN_HOURS_CIRCADIAN
        && row.coverage_min as f64 / 60.0 >= MIN_HOURS_CIRCADIAN
        && cos_n >= MIN_HOURS_CIRCADIAN as i64) as i64;

    // rsp + hourly 汇总
    let mut rsp = Vec::new();
    let day_key = (day_ms + TZ_OFFSET_MS).div_euclid(DAY_MS);
    let mut pause2 = 0i64;
    let mut pause3 = 0i64;
    let mut ectopic = 0i64;
    let mut tachy_hours = 0i64;
    for i in 0..input.hourly_t_ms.len().min(input.hourly_rsp.len()) {
        if local_day_index(input.hourly_t_ms[i]) != day_key {
            continue;
        }
        let v = input.hourly_rsp[i] as f64;
        if v.is_finite() {
            rsp.push(v);
        }
        if i < input.hourly_pause2.len() {
            pause2 += input.hourly_pause2[i] as i64;
        }
        if i < input.hourly_pause3.len() {
            pause3 += input.hourly_pause3[i] as i64;
        }
        if i < input.hourly_ectopic.len() {
            ectopic += input.hourly_ectopic[i] as i64;
        }
        if i < input.hourly_tachy.len() && input.hourly_tachy[i] > 0.0 {
            tachy_hours += 1;
        }
    }
    row.rsp_bpm_median = median(rsp.clone());
    row.rsp_hours = rsp.len() as i64;
    row.pause_gt2s = pause2;
    row.pause_gt3s = pause3;
    row.ectopic_count = ectopic;
    row.tachy_hours = tachy_hours;

    // 静息档
    let (gate, gate_ref) = personal_gate(input.hr1_ms, input.hr1_hr);
    row.rest_hr_gate = Some(gate);
    row.rest_hr_ref = gate_ref;
    let rest: Vec<&metrics::Hrv5MinRow> = hrv_rows
        .iter()
        .filter(|h| {
            h.usable && h.mean_hr.map(|v| v <= gate).unwrap_or(false) && h.n_nn >= REST_MIN_NN
        })
        .collect();
    row.rest_win_n = rest.len() as i64;
    row.rest_frac = if hrv_rows.is_empty() {
        None
    } else {
        Some(rest.len() as f64 / hrv_rows.len() as f64)
    };
    if rest.len() >= 3 {
        row.rest_hr = median(rest.iter().filter_map(|h| h.mean_hr).collect());
        row.rest_rmssd = median(rest.iter().filter_map(|h| h.rmssd).collect());
        row.rest_sdnn = median(rest.iter().filter_map(|h| h.sdnn).collect());
        row.rest_dfa_a1 = median(rest.iter().filter_map(|h| h.dfa_a1).collect());
        row.rest_dc_ms = median(rest.iter().filter_map(|h| h.dc_ms).collect());
        row.rest_ac_ms = median(rest.iter().filter_map(|h| h.ac_ms).collect());
    }

    // 静息心率：30 min 滚动中位的最低值
    let day_hr1: Vec<(f64, f64)> = hr1_all
        .iter()
        .copied()
        .filter(|(_, v)| v.is_finite())
        .collect();
    if day_hr1.len() >= 20 {
        let mut best: Option<f64> = None;
        for i in 0..day_hr1.len() {
            let lo = day_hr1[i].0 - 30.0 * 60_000.0;
            let vals: Vec<f64> = day_hr1[..=i]
                .iter()
                .filter(|(t, _)| *t > lo)
                .map(|(_, v)| *v)
                .collect();
            if vals.len() >= 20 {
                if let Some(m) = median(vals) {
                    best = Some(best.map_or(m, |b: f64| b.min(m)));
                }
            }
        }
        row.resting_hr = best;
    }
    row.active_min = day_hr1.iter().filter(|(_, v)| *v > 100.0).count() as i64;

    // RR>2s / 漏检
    let mut rr2 = 0i64;
    let mut rr3 = 0i64;
    let mut missed_n = 0i64;
    let mut pause_candidate = 0i64;
    for i in 0..rr_all.len() {
        if rr_all[i] > 2000.0 {
            rr2 += 1;
            if !miss[i] {
                pause_candidate += 1;
            }
        }
        if rr_all[i] > 3000.0 {
            rr3 += 1;
        }
        if miss[i] {
            missed_n += 1;
        }
    }
    row.rr_gt2s_count = rr2;
    row.rr_gt3s_count = rr3;
    row.missed_beat_suspect_count = missed_n;
    row.pause_candidate_gt2s = pause_candidate;

    // HRT / 心律失常
    let hrt = daily_support::hrt_summary(&rr_all, &nn_mask);
    row.n_vpcs = hrt.n_vpcs;
    row.to_pct = hrt.to_pct;
    row.ts_ms_per_beat = hrt.ts_ms_per_beat;
    row.tt = hrt.tt;
    row.hrt_class = hrt.hrt_class;
    row.hrt_usable = hrt.hrt_usable as i64;
    let ar = daily_support::arrhythmia_patterns(&rr_all, &ect);
    row.couplets = ar.couplets;
    row.triplets = ar.triplets;
    row.nsvt = ar.nsvt;
    row.bigeminy_runs = ar.bigeminy_runs;
    row.pvc_burden_pct = ar.pvc_burden_pct;
    row.pac_burden_pct = ar.pac_burden_pct;

    row
}

impl DailyRow {
    fn update_day_extras(&mut self, nn: &[f64]) {
        if nn.len() < 10 {
            return;
        }
        if let Some(bp) = daily_support::band_powers_full(nn) {
            self.tp_ms2 = Some(bp.tp);
            self.ulf_ms2 = bp.ulf;
            self.vlf_ms2 = Some(bp.vlf);
            self.lf_ms2 = Some(bp.lf);
            self.hf_ms2 = Some(bp.hf);
            self.lf_nu = bp.lf_nu;
            self.hf_nu = bp.hf_nu;
            self.lf_hf = bp.lf_hf;
            self.f_slope = bp.f_slope;
        }
        self.sampen = daily_support::entropy_sample(nn);
        let hrf = daily_support::heart_rate_fragmentation(nn);
        self.pip = hrf.pip;
        self.ials = hrf.ials;
        self.pss = hrf.pss;
        self.pas = hrf.pas;
        let dr = daily_support::decel_runs(nn);
        self.dr2 = dr.dr2;
        self.dr4 = dr.dr4;
        self.dr8 = dr.dr8;
    }

    pub fn to_json(&self) -> String {
        let mut out = String::from("{");
        macro_rules! sf {
            ($k:literal, $v:expr) => {
                out.push_str(&format!("\"{}\":{},", $k, fmt_f($v)));
            };
        }
        macro_rules! si {
            ($k:literal, $v:expr) => {
                out.push_str(&format!("\"{}\":{},", $k, $v));
            };
        }
        macro_rules! soi {
            ($k:literal, $v:expr) => {
                out.push_str(&format!("\"{}\":{},", $k, fmt_opt_i($v)));
            };
        }
        macro_rules! ss {
            ($k:literal, $v:expr) => {
                out.push_str(&format!("\"{}\":\"{}\",", $k, json_escape($v)));
            };
        }
        ss!("day_ts", &self.day_ts);
        si!("n_records", self.n_records);
        ss!("primary_record_id", &self.primary_record_id);
        ss!("records", &self.records);
        ss!("t0_local", &self.t0_local);
        ss!("t_end_local", &self.t_end_local);
        sf!("span_h", self.span_h);
        si!("coverage_min", self.coverage_min);
        sf!("coverage_pct", self.coverage_pct);
        si!("n_beats", self.n_beats);
        si!("n_nn", self.n_nn);
        sf!("nn_pct", self.nn_pct);
        sf!("mean_sqi", self.mean_sqi);
        sf!("artifact_frac", self.artifact_frac);
        sf!("mean_hr", self.mean_hr);
        sf!("min_hr", self.min_hr);
        sf!("max_hr", self.max_hr);
        sf!("p05_hr", self.p05_hr);
        sf!("p95_hr", self.p95_hr);
        sf!("gap_max_s", self.gap_max_s);
        si!("n_gap_gt60s", self.n_gap_gt60s);
        si!("n_gap_gt5min", self.n_gap_gt5min);
        sf!("sdnn", self.sdnn);
        sf!("rmssd", self.rmssd);
        sf!("pnn50", self.pnn50);
        sf!("mean_nn", self.mean_nn);
        sf!("hti", self.hti);
        sf!("tinn", self.tinn);
        sf!("sd1", self.sd1);
        sf!("sd2", self.sd2);
        sf!("sd1_sd2", self.sd1_sd2);
        sf!("poincare_ellipse_area", self.poincare_ellipse_area);
        sf!("dfa_a1", self.dfa_a1);
        sf!("dfa_a2", self.dfa_a2);
        sf!("dc_ms", self.dc_ms);
        sf!("ac_ms", self.ac_ms);
        si!("prsa_n_anchor", self.prsa_n_anchor);
        sf!("night_hr_clock", self.night_hr_clock);
        sf!("day_hr_clock", self.day_hr_clock);
        sf!("hr_dip_pct", self.hr_dip_pct);
        si!("hr_dip_normal", self.hr_dip_normal);
        si!("night_beats", self.night_beats);
        si!("day_beats", self.day_beats);
        sf!("day_hr_gt100_pct", self.day_hr_gt100_pct);
        si!("hr_dip_reliable", self.hr_dip_reliable);
        sf!("cos_mesor_bpm", self.cos_mesor_bpm);
        sf!("cos_amp_bpm", self.cos_amp_bpm);
        sf!("cos_peak_hour", self.cos_peak_hour);
        sf!("cos_r2", self.cos_r2);
        si!("cos_n_hours", self.cos_n_hours);
        si!("circadian_ok", self.circadian_ok);
        si!("n_hrv_windows", self.n_hrv_windows);
        sf!("usable_frac", self.usable_frac);
        sf!("rsp_bpm_median", self.rsp_bpm_median);
        si!("rsp_hours", self.rsp_hours);
        si!("pause_gt2s", self.pause_gt2s);
        si!("pause_gt3s", self.pause_gt3s);
        si!("ectopic_count", self.ectopic_count);
        si!("tachy_hours", self.tachy_hours);
        si!("rest_win_n", self.rest_win_n);
        sf!("rest_frac", self.rest_frac);
        sf!("rest_hr_gate", self.rest_hr_gate);
        sf!("rest_hr_ref", self.rest_hr_ref);
        sf!("rest_hr", self.rest_hr);
        sf!("rest_rmssd", self.rest_rmssd);
        sf!("rest_sdnn", self.rest_sdnn);
        sf!("rest_dfa_a1", self.rest_dfa_a1);
        sf!("rest_dc_ms", self.rest_dc_ms);
        sf!("rest_ac_ms", self.rest_ac_ms);
        sf!("resting_hr", self.resting_hr);
        si!("active_min", self.active_min);
        si!("n_vpcs", self.n_vpcs);
        sf!("to_pct", self.to_pct);
        sf!("ts_ms_per_beat", self.ts_ms_per_beat);
        sf!("tt", self.tt);
        sf!("hrt_class", self.hrt_class);
        si!("hrt_usable", self.hrt_usable);
        si!("couplets", self.couplets);
        si!("triplets", self.triplets);
        soi!("nsvt", self.nsvt);
        si!("bigeminy_runs", self.bigeminy_runs);
        sf!("pvc_burden_pct", self.pvc_burden_pct);
        sf!("pac_burden_pct", self.pac_burden_pct);
        si!("rr_gt2s_count", self.rr_gt2s_count);
        si!("rr_gt3s_count", self.rr_gt3s_count);
        si!("missed_beat_suspect_count", self.missed_beat_suspect_count);
        si!("pause_candidate_gt2s", self.pause_candidate_gt2s);
        si!("sdann_n_segments", self.sdann_n_segments);
        sf!("sdann", self.sdann);
        sf!("sdnn_index", self.sdnn_index);
        ss!("formula_version", &self.formula_version);
        sf!("tp_ms2", self.tp_ms2);
        sf!("ulf_ms2", self.ulf_ms2);
        sf!("vlf_ms2", self.vlf_ms2);
        sf!("lf_ms2", self.lf_ms2);
        sf!("hf_ms2", self.hf_ms2);
        sf!("lf_nu", self.lf_nu);
        sf!("hf_nu", self.hf_nu);
        sf!("lf_hf", self.lf_hf);
        sf!("f_slope", self.f_slope);
        sf!("sampen", self.sampen);
        sf!("pip", self.pip);
        sf!("ials", self.ials);
        sf!("pss", self.pss);
        sf!("pas", self.pas);
        soi!("dr2", self.dr2);
        soi!("dr4", self.dr4);
        soi!("dr8", self.dr8);
        if out.ends_with(',') {
            out.pop();
        }
        out.push('}');
        out
    }
}

fn fmt_f(v: Option<f64>) -> String {
    match v {
        Some(x) if x.is_finite() => format!("{}", x),
        _ => "null".to_string(),
    }
}

fn fmt_opt_i(v: Option<i64>) -> String {
    v.map(|x| x.to_string())
        .unwrap_or_else(|| "null".to_string())
}

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(
        day: &'a str,
        rids: &'a str,
        t: &'a [f64],
        rr: &'a [f64],
        nn: &'a [u8],
        q: &'a [f32],
        ec: &'a [u8],
        mi: &'a [u8],
        rec: &'a [u16],
    ) -> DailyInput<'a> {
        DailyInput {
            day,
            rids,
            t_ms: t,
            rr_ms: rr,
            is_nn: nn,
            quality: q,
            ectopic: ec,
            missed: mi,
            record_idx: rec,
            hourly_t_ms: &[],
            hourly_rsp: &[],
            hourly_pause2: &[],
            hourly_pause3: &[],
            hourly_ectopic: &[],
            hourly_tachy: &[],
            hr1_ms: &[],
            hr1_hr: &[],
        }
    }

    #[test]
    fn empty_input_is_null_row() {
        let r = compute(&input("2026-11-09", "", &[], &[], &[], &[], &[], &[], &[]));
        assert_eq!(r.n_beats, 0);
        assert_eq!(r.formula_version, FORMULA_VERSION);
        assert!(r
            .to_json()
            .contains("\"day_ts\":\"2026-11-09T00:00:00+08:00\""));
    }

    #[test]
    fn multi_record_same_day() {
        let t: Vec<f64> = (0..300)
            .map(|i| 1_700_000_000_000.0 + i as f64 * 800.0)
            .collect();
        let rr = vec![800.0f64; 300];
        let nn = vec![1u8; 300];
        let q = vec![0.9f32; 300];
        let ec = vec![0u8; 300];
        let mi = vec![0u8; 300];
        let rec: Vec<u16> = (0..300).map(|i| if i < 100 { 0 } else { 1 }).collect();
        let r = compute(&input(
            "2023-11-15",
            "R1|R2",
            &t,
            &rr,
            &nn,
            &q,
            &ec,
            &mi,
            &rec,
        ));
        assert_eq!(r.n_records, 2);
        assert_eq!(r.records, "R2|R1");
        assert!(r.sdnn.unwrap() >= 0.0);
    }
}
