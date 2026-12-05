//! 真实一天对拍：Python `build_daily.py` 的 109 列 vs Rust `daily::compute`。
//!
//! 生成输入：
//!   python scripts/dev/daily_oracle.py --repo <主仓> --day 2026-11-09
//! 跑：
//!   $env:DAILY_ORACLE_DIR="<主仓>/.tmp/daily-oracle"; cargo test --release --test daily_oracle
//!
//! 没有环境变量时跳过（CI 不依赖本地数据）。

use std::fs;
use std::path::PathBuf;

use ecg_core::daily::{compute, DailyInput, DailyRow};

fn parse_f64(s: &str) -> f64 {
    if s == "nan" {
        f64::NAN
    } else {
        s.parse::<f64>().unwrap_or(f64::NAN)
    }
}

fn get_num(r: &DailyRow, k: &str) -> Option<f64> {
    let v = match k {
        "day_ts" | "primary_record_id" | "records" | "t0_local" | "t_end_local"
        | "formula_version" => return None,
        "n_records" => r.n_records as f64,
        "span_h" => r.span_h?,
        "coverage_min" => r.coverage_min as f64,
        "coverage_pct" => r.coverage_pct?,
        "n_beats" => r.n_beats as f64,
        "n_nn" => r.n_nn as f64,
        "nn_pct" => r.nn_pct?,
        "mean_sqi" => r.mean_sqi?,
        "artifact_frac" => r.artifact_frac?,
        "mean_hr" => r.mean_hr?,
        "min_hr" => r.min_hr?,
        "max_hr" => r.max_hr?,
        "p05_hr" => r.p05_hr?,
        "p95_hr" => r.p95_hr?,
        "gap_max_s" => r.gap_max_s?,
        "n_gap_gt60s" => r.n_gap_gt60s as f64,
        "n_gap_gt5min" => r.n_gap_gt5min as f64,
        "sdnn" => r.sdnn?,
        "rmssd" => r.rmssd?,
        "pnn50" => r.pnn50?,
        "mean_nn" => r.mean_nn?,
        "hti" => r.hti?,
        "tinn" => r.tinn?,
        "sd1" => r.sd1?,
        "sd2" => r.sd2?,
        "sd1_sd2" => r.sd1_sd2?,
        "poincare_ellipse_area" => r.poincare_ellipse_area?,
        "dfa_a1" => r.dfa_a1?,
        "dfa_a2" => r.dfa_a2?,
        "dc_ms" => r.dc_ms?,
        "ac_ms" => r.ac_ms?,
        "prsa_n_anchor" => r.prsa_n_anchor as f64,
        "night_hr_clock" => r.night_hr_clock?,
        "day_hr_clock" => r.day_hr_clock?,
        "hr_dip_pct" => r.hr_dip_pct?,
        "hr_dip_normal" => r.hr_dip_normal as f64,
        "night_beats" => r.night_beats as f64,
        "day_beats" => r.day_beats as f64,
        "day_hr_gt100_pct" => r.day_hr_gt100_pct?,
        "hr_dip_reliable" => r.hr_dip_reliable as f64,
        "cos_mesor_bpm" => r.cos_mesor_bpm?,
        "cos_amp_bpm" => r.cos_amp_bpm?,
        "cos_peak_hour" => r.cos_peak_hour?,
        "cos_r2" => r.cos_r2?,
        "cos_n_hours" => r.cos_n_hours as f64,
        "circadian_ok" => r.circadian_ok as f64,
        "n_hrv_windows" => r.n_hrv_windows as f64,
        "usable_frac" => r.usable_frac?,
        "rsp_bpm_median" => r.rsp_bpm_median?,
        "rsp_hours" => r.rsp_hours as f64,
        "pause_gt2s" => r.pause_gt2s as f64,
        "pause_gt3s" => r.pause_gt3s as f64,
        "ectopic_count" => r.ectopic_count as f64,
        "tachy_hours" => r.tachy_hours as f64,
        "rest_win_n" => r.rest_win_n as f64,
        "rest_frac" => r.rest_frac?,
        "rest_hr_gate" => r.rest_hr_gate?,
        "rest_hr_ref" => r.rest_hr_ref?,
        "rest_hr" => r.rest_hr?,
        "rest_rmssd" => r.rest_rmssd?,
        "rest_sdnn" => r.rest_sdnn?,
        "rest_dfa_a1" => r.rest_dfa_a1?,
        "rest_dc_ms" => r.rest_dc_ms?,
        "rest_ac_ms" => r.rest_ac_ms?,
        "resting_hr" => r.resting_hr?,
        "active_min" => r.active_min as f64,
        "n_vpcs" => r.n_vpcs as f64,
        "to_pct" => r.to_pct?,
        "ts_ms_per_beat" => r.ts_ms_per_beat?,
        "tt" => r.tt?,
        "hrt_class" => r.hrt_class?,
        "hrt_usable" => r.hrt_usable as f64,
        "couplets" => r.couplets as f64,
        "triplets" => r.triplets as f64,
        "nsvt" => r.nsvt? as f64,
        "bigeminy_runs" => r.bigeminy_runs as f64,
        "pvc_burden_pct" => r.pvc_burden_pct?,
        "pac_burden_pct" => r.pac_burden_pct?,
        "rr_gt2s_count" => r.rr_gt2s_count as f64,
        "rr_gt3s_count" => r.rr_gt3s_count as f64,
        "missed_beat_suspect_count" => r.missed_beat_suspect_count as f64,
        "pause_candidate_gt2s" => r.pause_candidate_gt2s as f64,
        "sdann_n_segments" => r.sdann_n_segments as f64,
        "sdann" => r.sdann?,
        "sdnn_index" => r.sdnn_index?,
        "tp_ms2" => r.tp_ms2?,
        "ulf_ms2" => r.ulf_ms2?,
        "vlf_ms2" => r.vlf_ms2?,
        "lf_ms2" => r.lf_ms2?,
        "hf_ms2" => r.hf_ms2?,
        "lf_nu" => r.lf_nu?,
        "hf_nu" => r.hf_nu?,
        "lf_hf" => r.lf_hf?,
        "f_slope" => r.f_slope?,
        "sampen" => r.sampen?,
        "pip" => r.pip?,
        "ials" => r.ials?,
        "pss" => r.pss?,
        "pas" => r.pas?,
        "dr2" => r.dr2? as f64,
        "dr4" => r.dr4? as f64,
        "dr8" => r.dr8? as f64,
        _ => panic!("未知列 {k}"),
    };
    Some(v)
}

fn get_str(r: &DailyRow, k: &str) -> Option<String> {
    match k {
        "day_ts" => Some(r.day_ts.clone()),
        "primary_record_id" => Some(r.primary_record_id.clone()),
        "records" => Some(r.records.clone()),
        "t0_local" => Some(r.t0_local.clone()),
        "t_end_local" => Some(r.t_end_local.clone()),
        "formula_version" => Some(r.formula_version.clone()),
        _ => None,
    }
}

#[test]
fn matches_python_oracle() {
    let Ok(dir) = std::env::var("DAILY_ORACLE_DIR") else {
        eprintln!("skip: DAILY_ORACLE_DIR 未设置");
        return;
    };
    let dir = PathBuf::from(dir);
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map(|e| e == "tsv").unwrap_or(false))
        .collect();
    files.sort();
    assert!(!files.is_empty(), "{} 下没有 .tsv", dir.display());

    let mut failures = Vec::new();
    for path in files {
        let text = fs::read_to_string(&path).unwrap();
        let mut day = String::new();
        let mut rids = String::new();
        let mut t = Vec::<f64>::new();
        let mut rr = Vec::<f64>::new();
        let mut nn = Vec::<u8>::new();
        let mut q = Vec::<f32>::new();
        let mut ec = Vec::<u8>::new();
        let mut mi = Vec::<u8>::new();
        let mut rec = Vec::<u16>::new();
        let mut ht = Vec::<f64>::new();
        let mut hr = Vec::<f32>::new();
        let mut hp2 = Vec::<i32>::new();
        let mut hp3 = Vec::<i32>::new();
        let mut hec = Vec::<i32>::new();
        let mut hta = Vec::<f32>::new();
        let mut r1t = Vec::<f64>::new();
        let mut r1h = Vec::<f32>::new();
        let mut expected: Vec<(String, Option<f64>, String)> = Vec::new();
        for line in text.lines() {
            let f: Vec<&str> = line.split('\t').collect();
            match f[0] {
                "META" => {
                    day = f[1].to_string();
                    rids = f[4].to_string();
                }
                "E" => {
                    t.push(f[1].parse().unwrap());
                    rr.push(parse_f64(f[2]));
                    nn.push(f[3].parse().unwrap());
                    q.push(f[4].parse().unwrap());
                    ec.push(f[5].parse().unwrap());
                    mi.push(f[6].parse().unwrap());
                    rec.push(f[7].parse().unwrap());
                }
                "H" => {
                    ht.push(f[1].parse().unwrap());
                    hr.push(parse_f64(f[2]) as f32);
                    hp2.push(f[3].parse().unwrap());
                    hp3.push(f[4].parse().unwrap());
                    hec.push(f[5].parse().unwrap());
                    hta.push(parse_f64(f[6]) as f32);
                }
                "R" => {
                    r1t.push(f[1].parse().unwrap());
                    r1h.push(parse_f64(f[2]) as f32);
                }
                "X" => {
                    let raw = f[2];
                    let (num, s) = if raw == "null" {
                        (None, String::new())
                    } else if let Ok(v) = raw.parse::<f64>() {
                        (Some(v), String::new())
                    } else {
                        (None, raw.to_string())
                    };
                    expected.push((f[1].to_string(), num, s));
                }
                other => panic!("未知行 {other}"),
            }
        }
        let input = DailyInput {
            day: &day,
            rids: &rids,
            t_ms: &t,
            rr_ms: &rr,
            is_nn: &nn,
            quality: &q,
            ectopic: &ec,
            missed: &mi,
            record_idx: &rec,
            hourly_t_ms: &ht,
            hourly_rsp: &hr,
            hourly_pause2: &hp2,
            hourly_pause3: &hp3,
            hourly_ectopic: &hec,
            hourly_tachy: &hta,
            hr1_ms: &r1t,
            hr1_hr: &r1h,
        };
        let out = compute(&input);
        for (k, want, want_s) in expected {
            if k == "computed_at" || k == "day_ts" || k == "formula_version" {
                continue;
            }
            if let Some(ws) = get_str(&out, &k) {
                if ws != want_s {
                    failures.push(format!(
                        "{}: {} rust={:?} py={:?}",
                        path.display(),
                        k,
                        ws,
                        want_s
                    ));
                }
                continue;
            }
            let got = get_num(&out, &k);
            match (got, want) {
                (None, None) => {}
                (Some(g), Some(w)) => {
                    let tol = 1e-6f64.max(w.abs() * 1e-4);
                    if (g - w).abs() > tol {
                        failures.push(format!(
                            "{}: {} rust={:.9} py={:.9} diff={:.3e}",
                            path.display(),
                            k,
                            g,
                            w,
                            (g - w).abs()
                        ));
                    }
                }
                (g, w) => {
                    failures.push(format!("{}: {} rust={:?} py={:?}", path.display(), k, g, w))
                }
            }
        }
    }
    if !failures.is_empty() {
        panic!("{} 列不一致:\n{}", failures.len(), failures.join("\n"));
    }
}
