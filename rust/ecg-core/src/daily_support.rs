//! daily 需要、但 `metrics.rs` 里还没接线的算法。
//!
//! 纯函数，口径逐行照 `nk2/pipeline/{spectral,features,hrt,dc_hrt}.py`。
//! 这些函数只服务 L2 `daily`；不改变已有 `hrv_5min` / `hourly` 的行为。
//!
//! 单位约定：NN/RR 一律 ms；百分数 0–100；不可用返回 `None`，计数类返回 0。

use crate::metrics;

// ---------------------------------------------------------------------------
// 频域（band_powers 的超集：ULF + 1/f 斜率）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct BandPowersFull {
    pub tp: f64,
    pub ulf: Option<f64>,
    pub vlf: f64,
    pub lf: f64,
    pub hf: f64,
    pub lf_nu: Option<f64>,
    pub hf_nu: Option<f64>,
    pub lf_hf: Option<f64>,
    pub f_slope: Option<f64>,
}

fn polyfit_slope(x: &[f64], y: &[f64]) -> Option<f64> {
    let n = x.len().min(y.len());
    if n < 2 {
        return None;
    }
    let mx = x[..n].iter().sum::<f64>() / n as f64;
    let my = y[..n].iter().sum::<f64>() / n as f64;
    let mut sxx = 0.0;
    let mut sxy = 0.0;
    for i in 0..n {
        let dx = x[i] - mx;
        sxx += dx * dx;
        sxy += dx * (y[i] - my);
    }
    if sxx <= 0.0 {
        None
    } else {
        Some(sxy / sxx)
    }
}

/// `spectral.band_powers`：ULF 只在 >=2 h 时输出，f_slope 在 0.0033–0.4 Hz 上回归。
pub fn band_powers_full(nn: &[f64]) -> Option<BandPowersFull> {
    let nn: Vec<f64> = nn
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .collect();
    if nn.len() < 10 {
        return None;
    }
    let dur_min = nn.iter().sum::<f64>() / 60_000.0;
    let y = metrics::tachogram(&nn)?;
    let nper = ((metrics::WELCH_NPERSEG_S * metrics::RESAMPLE_HZ).round() as usize)
        .min(y.len())
        .max(64);
    let (f, p) = metrics::welch_density(&y, metrics::RESAMPLE_HZ, nper)?;
    if f.len() < 2 {
        return None;
    }
    let df = f[1] - f[0];
    if df <= 0.0 {
        return None;
    }
    let power = |lo: f64, hi: f64| -> f64 {
        let mut s = 0.0;
        for k in 0..f.len() {
            if f[k] >= lo && f[k] < hi {
                s += p[k];
            }
        }
        s * df
    };
    let ulf = power(0.0, metrics::BAND_VLF.0);
    let vlf = power(metrics::BAND_VLF.0, metrics::BAND_VLF.1);
    let lf = power(metrics::BAND_LF.0, metrics::BAND_LF.1);
    let hf = power(metrics::BAND_HF.0, metrics::BAND_HF.1);
    let tp = ulf + vlf + lf + hf;
    let lf_hf_sum = lf + hf;
    let (lf_nu, hf_nu) = if lf_hf_sum > 0.0 {
        (Some(100.0 * lf / lf_hf_sum), Some(100.0 * hf / lf_hf_sum))
    } else {
        (None, None)
    };

    let mut xs = Vec::new();
    let mut ys = Vec::new();
    for k in 0..f.len() {
        if f[k] >= metrics::BAND_VLF.0 && f[k] <= metrics::BAND_HF.1 && p[k] > 0.0 {
            xs.push(f[k].log10());
            ys.push(p[k].log10());
        }
    }
    let f_slope = if xs.len() >= 8 {
        polyfit_slope(&xs, &ys)
    } else {
        None
    };

    Some(BandPowersFull {
        tp,
        ulf: if dur_min >= 120.0 { Some(ulf) } else { None },
        vlf,
        lf,
        hf,
        lf_nu,
        hf_nu,
        lf_hf: if hf > 0.0 { Some(lf / hf) } else { None },
        f_slope,
    })
}

// ---------------------------------------------------------------------------
// Sample entropy（Richman & Moorman 2000；m=2, r=0.2×SD）
// ---------------------------------------------------------------------------

const ENTROPY_MAX_BEATS: usize = 5000;

fn count_template_pairs(seq: &[f64], m: usize, tol: f64) -> usize {
    if seq.len() < m + 1 {
        return 0;
    }
    let n = seq.len() - m + 1;
    let mut cnt = 0usize;
    for i in 0..n.saturating_sub(1) {
        for j in (i + 1)..n {
            let mut ok = true;
            for k in 0..m {
                if (seq[i + k] - seq[j + k]).abs() > tol {
                    ok = false;
                    break;
                }
            }
            if ok {
                cnt += 1;
            }
        }
    }
    cnt
}

pub fn entropy_sample(nn: &[f64]) -> Option<f64> {
    let mut nn: Vec<f64> = nn
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .collect();
    if nn.len() < 100 {
        return None;
    }
    nn.truncate(ENTROPY_MAX_BEATS);
    let n = nn.len() as f64;
    let mean = nn.iter().sum::<f64>() / n;
    let var = nn.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>() / (n - 1.0);
    let sd = var.sqrt();
    if !sd.is_finite() || sd <= 0.0 {
        return None;
    }
    let tol = 0.2 * sd;
    let b = count_template_pairs(&nn, 2, tol);
    if b == 0 {
        return None;
    }
    let a = count_template_pairs(&nn, 3, tol);
    if a == 0 {
        return None;
    }
    let val = -(a as f64 / b as f64).ln();
    val.is_finite().then_some(val)
}

// ---------------------------------------------------------------------------
// 心率碎裂 HRF（Costa 2017）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct Hrf {
    pub pip: Option<f64>,
    pub ials: Option<f64>,
    pub pss: Option<f64>,
    pub pas: Option<f64>,
}

fn run_lengths_bool(mask: &[bool]) -> Vec<usize> {
    let mut out = Vec::new();
    let mut cur = 0usize;
    for &m in mask {
        if m {
            cur += 1;
        } else if cur > 0 {
            out.push(cur);
            cur = 0;
        }
    }
    if cur > 0 {
        out.push(cur);
    }
    out
}

pub fn heart_rate_fragmentation(nn: &[f64]) -> Hrf {
    let nn: Vec<f64> = nn.iter().copied().filter(|v| v.is_finite()).collect();
    if nn.len() < 30 {
        return Hrf::default();
    }
    let d: Vec<f64> = nn.windows(2).map(|w| w[1] - w[0]).collect();
    let alpha: Vec<i8> = d
        .iter()
        .filter(|v| **v != 0.0)
        .map(|v| if *v > 0.0 { 1 } else { -1 })
        .collect();
    let n_alpha = alpha.len();
    if n_alpha < 4 {
        return Hrf::default();
    }
    let changes: Vec<bool> = alpha.windows(2).map(|w| w[0] != w[1]).collect();
    let pip = 100.0 * changes.iter().filter(|&&c| c).count() as f64 / (n_alpha - 1) as f64;

    let mut bounds = vec![0usize];
    for (i, c) in changes.iter().enumerate() {
        if *c {
            bounds.push(i + 1);
        }
    }
    bounds.push(n_alpha);
    let mut lens = Vec::with_capacity(bounds.len() - 1);
    for w in bounds.windows(2) {
        lens.push(w[1] - w[0]);
    }
    let total: usize = lens.iter().sum();
    if total == 0 {
        return Hrf::default();
    }
    let n_s = lens.len();
    let ials = n_s as f64 / total as f64;
    let short: usize = lens.iter().filter(|&&l| l < 3).sum();
    let pss = 100.0 * short as f64 / total as f64;

    let mut alt_n = 0usize;
    for r in run_lengths_bool(&changes) {
        if r >= 3 {
            alt_n += r + 1;
        }
    }
    let pas = 100.0 * alt_n as f64 / total as f64;
    Hrf {
        pip: Some(pip),
        ials: Some(ials),
        pss: Some(pss),
        pas: Some(pas),
    }
}

// ---------------------------------------------------------------------------
// 减速跑 DR2/DR4/DR8（Guzik 2012）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct DecelRuns {
    pub dr2: Option<i64>,
    pub dr4: Option<i64>,
    pub dr8: Option<i64>,
}

pub fn decel_runs(nn: &[f64]) -> DecelRuns {
    let nn: Vec<f64> = nn.iter().copied().filter(|v| v.is_finite()).collect();
    if nn.len() < 30 {
        return DecelRuns::default();
    }
    let dec: Vec<bool> = nn.windows(2).map(|w| w[1] < w[0]).collect();
    let runs = run_lengths_bool(&dec);
    let count = |k: usize| runs.iter().filter(|&&r| r >= k).count() as i64;
    DecelRuns {
        dr2: Some(count(2)),
        dr4: Some(count(4)),
        dr8: Some(count(8)),
    }
}

// ---------------------------------------------------------------------------
// HRT（Schmidt 1999 / Grimm 2003）
// ---------------------------------------------------------------------------

const N_PRE: usize = 5;
const N_POST: usize = 15;
const HRT_SEG: usize = 5;
const HRT_MIN_PVC: usize = 20;
const RFI_COUPL_MAX: f64 = 0.80;
const RFI_COMP_MIN: f64 = 1.20;
const REG_MIN_MS: f64 = 300.0;
const REG_MAX_MS: f64 = 2000.0;
const REG_REL_TOL: f64 = 0.20;
const REG_ABS_TOL: f64 = 200.0;
const TO_NORMAL: f64 = 0.0;
const TS_NORMAL: f64 = 2.5;

#[derive(Clone, Copy, Debug, Default)]
pub struct Hrt {
    pub n_vpcs: i64,
    pub to_pct: Option<f64>,
    pub ts_ms_per_beat: Option<f64>,
    pub tt: Option<f64>,
    pub hrt_class: Option<f64>,
    pub hrt_usable: bool,
}

struct Vpcs {
    pre: [f64; N_PRE],
    post: [f64; N_POST],
}

fn grim_vpcs(rr: &[f64], b: usize, is_nn: &[bool]) -> Option<Vpcs> {
    if b < 1 + N_PRE || b + N_POST >= rr.len() || is_nn.len() != rr.len() {
        return None;
    }
    if !is_nn[b - 1 - N_PRE..=b + N_POST].iter().all(|&v| v) {
        return None;
    }
    let mut pre = [0.0f64; N_PRE];
    for i in 0..N_PRE {
        pre[i] = rr[b - 1 - N_PRE + i];
        if !pre[i].is_finite() {
            return None;
        }
    }
    let mut post = [0.0f64; N_POST];
    for i in 0..N_POST {
        post[i] = rr[b + 1 + i];
        if !post[i].is_finite() {
            return None;
        }
    }
    let coupl = rr[b - 1];
    let comp = rr[b];
    if !coupl.is_finite() || !comp.is_finite() {
        return None;
    }
    let mut reg = Vec::with_capacity(N_PRE + N_POST);
    reg.extend_from_slice(&pre);
    reg.extend_from_slice(&post);
    if reg.iter().any(|&v| v < REG_MIN_MS || v > REG_MAX_MS) {
        return None;
    }
    let rfi = pre.iter().sum::<f64>() / N_PRE as f64;
    if rfi <= 0.0 || coupl > RFI_COUPL_MAX * rfi || comp < RFI_COMP_MIN * rfi {
        return None;
    }
    let prev0 = if b >= 2 + N_PRE {
        rr[b - 2 - N_PRE]
    } else {
        // Python 的负下标在这里等价于 rr[-1]；保留同口径。
        *rr.last().unwrap_or(&f64::NAN)
    };
    let mut prevs = Vec::with_capacity(reg.len());
    prevs.push(prev0);
    prevs.extend_from_slice(&reg[..reg.len() - 1]);
    for i in 0..reg.len() {
        let dev_rel = (reg[i] - rfi).abs() / rfi;
        let dev_abs = (reg[i] - prevs[i]).abs();
        if dev_rel > REG_REL_TOL && dev_abs > REG_ABS_TOL {
            return None;
        }
    }
    Some(Vpcs { pre, post })
}

fn hrt_params(v: &Vpcs) -> (f64, f64, i64) {
    let refv = (v.pre[N_PRE - 1] + v.pre[N_PRE - 2]) / 2.0;
    let to = 100.0 * ((v.post[0] + v.post[1]) / 2.0 - refv) / refv;
    let mut slopes = Vec::with_capacity(N_POST - HRT_SEG + 1);
    for j in 0..=(N_POST - HRT_SEG) {
        let ys = &v.post[j..j + HRT_SEG];
        let xs: Vec<f64> = (0..HRT_SEG).map(|k| k as f64).collect();
        slopes.push(polyfit_slope(&xs, ys).unwrap_or(0.0));
    }
    let mut best = 0usize;
    for i in 1..slopes.len() {
        if slopes[i] > slopes[best] {
            best = i;
        }
    }
    (to, slopes[best], best as i64 + 1)
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n == 0 {
        return f64::NAN;
    }
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

pub fn hrt_summary(rr: &[f64], is_nn: &[bool]) -> Hrt {
    let mut out = Hrt {
        n_vpcs: 0,
        ..Default::default()
    };
    if rr.len() < N_PRE + N_POST + 3 || is_nn.len() != rr.len() {
        return out;
    }
    let mut to = Vec::new();
    let mut ts = Vec::new();
    let mut tt = Vec::new();
    for b in 1..rr.len() {
        if let Some(v) = grim_vpcs(rr, b, is_nn) {
            let (a, c, d) = hrt_params(&v);
            to.push(a);
            ts.push(c);
            tt.push(d as f64);
        }
    }
    out.n_vpcs = to.len() as i64;
    out.hrt_usable = out.n_vpcs as usize >= HRT_MIN_PVC;
    if out.n_vpcs == 0 {
        return out;
    }
    let to_m = median(to);
    let ts_m = median(ts);
    let tt_m = median(tt);
    if !out.hrt_usable {
        return out;
    }
    out.to_pct = Some(to_m);
    out.ts_ms_per_beat = Some(ts_m);
    out.tt = Some(tt_m);
    let to_ab = to_m >= TO_NORMAL;
    let ts_ab = ts_m <= TS_NORMAL;
    out.hrt_class = Some(if to_ab && ts_ab {
        2.0
    } else if to_ab || ts_ab {
        1.0
    } else {
        0.0
    });
    out
}

// ---------------------------------------------------------------------------
// 心律失常模式（从 ectopic 编码统计）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct Arrhythmia {
    pub couplets: i64,
    pub triplets: i64,
    pub nsvt: Option<i64>,
    pub bigeminy_runs: i64,
    pub pvc_burden_pct: Option<f64>,
    pub pac_burden_pct: Option<f64>,
}

fn burden_pct(rr: &[f64], mask: &[bool]) -> Option<f64> {
    let total: f64 = rr.iter().sum();
    if total <= 0.0 {
        return None;
    }
    let hit: f64 = rr
        .iter()
        .zip(mask)
        .filter(|(_, &m)| m)
        .map(|(v, _)| *v)
        .sum();
    Some(100.0 * hit / total)
}

/// ectopic: 0=none, 1=PVC_like, 2=PAC_like。
pub fn arrhythmia_patterns(rr: &[f64], ectopic: &[u8]) -> Arrhythmia {
    let mut out = Arrhythmia::default();
    if rr.len() != ectopic.len() {
        return out;
    }
    let mask: Vec<bool> = ectopic.iter().map(|&c| c != 0).collect();
    let pvc: Vec<bool> = ectopic.iter().map(|&c| c == 1).collect();
    let pac: Vec<bool> = ectopic.iter().map(|&c| c == 2).collect();
    let runs = run_lengths_bool(&mask);
    out.couplets = runs.iter().filter(|&&r| r == 2).count() as i64;
    out.triplets = runs.iter().filter(|&&r| r == 3).count() as i64;

    let idx: Vec<usize> = mask
        .iter()
        .enumerate()
        .filter(|(_, &m)| m)
        .map(|(i, _)| i)
        .collect();
    let mut chains = 0i64;
    if idx.len() >= 3 {
        let mut cur = 1usize;
        for w in idx.windows(2) {
            if w[1] == w[0] + 2 {
                cur += 1;
            } else {
                if cur >= 3 {
                    chains += 1;
                }
                cur = 1;
            }
        }
        if cur >= 3 {
            chains += 1;
        }
    }
    out.bigeminy_runs = chains;

    let pvc_runs = run_lengths_bool(
        &mask
            .iter()
            .zip(&pvc)
            .map(|(&m, &p)| m && p)
            .collect::<Vec<_>>(),
    );
    out.nsvt = Some(pvc_runs.iter().filter(|&&r| r >= 3).count() as i64);
    out.pvc_burden_pct = burden_pct(
        rr,
        &mask
            .iter()
            .zip(&pvc)
            .map(|(&m, &p)| m && p)
            .collect::<Vec<_>>(),
    );
    out.pac_burden_pct = burden_pct(
        rr,
        &mask
            .iter()
            .zip(&pac)
            .map(|(&m, &p)| m && p)
            .collect::<Vec<_>>(),
    );
    out
}
