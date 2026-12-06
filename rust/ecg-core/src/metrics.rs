//! L2 指标表计算。参考实现（口径唯一真值）：
//!
//! * `nk2/pipeline/metrics.py` —— 时域 / Poincaré / HTI / TINN / NN 滤波 / 事件负荷
//! * `nk2/pipeline/features.py` —— DFA α1/α2
//! * `nk2/pipeline/spectral.py` —— 频带功率（三次样条重采样 4 Hz + Welch）
//! * `nk2/pipeline/dc_hrt.py` —— PRSA 的 DC / AC
//! * `nk2/pipeline/build_metrics.py` —— 四张表的组装逻辑（分桶、聚合、版本列）
//!
//! 设计约束
//! --------
//! * **不依赖任何统计库**：所有公式按 Python 原实现逐行移植，随机数/并行归约一律不用，
//!   保证 wasm 与原生的浮点结果一致。
//! * 输入是 `Beats`（L1 语义），**末拍 `rr_ms` 为 NaN**：所有指标计算前统一按
//!   「RR 有限」过滤，等价于 Python 侧 `events` 表里只有 N−1 行的口径。
//! * MVP 范围见 `docs/cloud-native-plan.md` §8。未覆盖的列**在 schema 里保留**、
//!   值写 NULL（由 `parquet_out` 决定），本模块对应字段用 `Option::None`。
//!
//! 与 Python 的输入差异（已与维护者对齐）
//! --------------------------------------
//! 形态学/早搏（`morph_corr` / `prominence_ratio` / `qrs_width_ms` / `ectopic_class` /
//! `ectopic_rule` / `ectopic_reliable`）需要回读 L0 波形，属于离线富化层，**不在浏览器
//! MVP 里**。因此依赖早搏 mask 的列（`couplets` / `triplets` / `nsvt` / `bigeminy_runs` /
//! `pvc_like_count` / `pac_like_count` / `ectopic_reliable_count` / `ectopic_count`）在这里
//! 是**计数类填 0、率值类填 NULL**；`pvc_burden_pct` / `pac_burden_pct` 恒 NULL。

use std::collections::BTreeMap;

use crate::types::{Beat, Beats};
use crate::METRICS_VERSION;

// ---------------------------------------------------------------------------
// 口径常量（与 nk2/pipeline/metrics.py 一一对应）
// ---------------------------------------------------------------------------

/// 1 分钟分桶宽度（ms）。
pub const HR_WIN_MS: i64 = 60_000;
/// 5 分钟分桶宽度（ms）。
pub const HRV_WIN_MS: i64 = 5 * 60_000;
/// 1 小时分桶宽度（ms）。
pub const HOUR_MS: i64 = 3_600_000;
/// `hrv_5min` 计算 HRV 时域所需的最少 NN 拍数（`build_hrv_5min`）。
pub const MIN_NN_HRV: usize = 10;
/// `hourly` 计算 HRV 所需的最少 NN 拍数（`build_hourly`）。
pub const MIN_NN_HOURLY: usize = 30;
/// `hourly` 计算 TINN 所需的最少 NN 拍数（几何法要求 ≥20 min）。
pub const MIN_NN_TINN: usize = 200;
/// `hrv_5min.usable` 要求的最少 NN 拍数。
pub const MIN_NN_USABLE: usize = 100;
/// `hrv_5min.usable` 允许的最大伪差比例。
pub const MAX_ARTIFACT_FRAC_USABLE: f64 = 0.2;
/// NN 拍数低于此值不算 HRV（`time_domain`）。
pub const MIN_NN_TIME_DOMAIN: usize = 2;

/// 心动过速阈值（bpm）。
pub const TACHY_BPM: f64 = 100.0;
/// 心动过缓阈值（bpm）。
pub const BRADY_BPM: f64 = 50.0;
/// 停搏事实阈值（ms，纯事实不解释）。
pub const PAUSE_MS: f64 = 2000.0;
/// 停搏严格事实阈值（ms）。
pub const PAUSE_STRICT_MS: f64 = 3000.0;
/// 早搏候选（宽松档）：本拍 < 0.85 × 31 拍局部中位数。
pub const ECTOPIC_SHORT: f64 = 0.85;
/// 早搏候选（宽松档）：下一拍 > 1.10 × 31 拍局部中位数。
pub const ECTOPIC_LONG: f64 = 1.10;
/// 滑动中位数窗口（拍）。
pub const MEDIAN_WIN: usize = 31;
/// 不规则负荷：30 s 窗。
pub const IRREG_WINDOW_S: f64 = 30.0;
/// 不规则负荷：pNN50 下限（%）。
pub const IRREG_PNN50: f64 = 40.0;
/// 不规则负荷：CV_RR 下限（%）。
pub const IRREG_CV: f64 = 10.0;
/// 不规则负荷：窗内最少拍数。
pub const IRREG_MIN_BEATS: usize = 20;
/// HTI/TINN 直方图 bin 宽度（ms）：1000/128（HRV 标准）。
pub const HTI_BIN_MS: f64 = 1000.0 / 128.0;
/// DFA α1 的尺度范围（拍，闭区间）。
pub const DFA_A1_SCALES: (usize, usize) = (4, 16);
/// DFA α2 的尺度范围（拍，闭区间，步长 4）。
pub const DFA_A2_SCALES: (usize, usize) = (16, 64);
/// PRSA 半窗（拍）。
pub const PRSA_L: usize = 5;

// 频域（与 spectral.py 对齐）
/// 重采样频率（Hz）。
pub(crate) const RESAMPLE_HZ: f64 = 4.0;
/// 频域最少时长（分钟）。
const MIN_MINUTES_FOR_BANDS: f64 = 2.0;
/// Welch 窗长（秒）⇒ `nperseg = round(256*4) = 1024`。
pub(crate) const WELCH_NPERSEG_S: f64 = 256.0;
/// Task Force 1996 频带（Hz，左闭右开）。
pub(crate) const BAND_VLF: (f64, f64) = (0.0033, 0.04);
pub(crate) const BAND_LF: (f64, f64) = (0.04, 0.15);
pub(crate) const BAND_HF: (f64, f64) = (0.15, 0.40);

// ---------------------------------------------------------------------------
// 行类型
// ---------------------------------------------------------------------------

/// `hr_1min` 一行。列顺序 = `data/metrics/hr_1min` 的物理列顺序。
#[derive(Clone, Debug, Default)]
pub struct Hr1MinRow {
    /// 分钟起点（Unix ms，UTC）。
    pub ts_ms: i64,
    pub n_beats: i64,
    pub mean_hr: f32,
    pub min_hr: f32,
    pub max_hr: f32,
    pub mean_rr_ms: f32,
    /// 该分钟内非 NN 拍占比（`1 - mean(is_nn)`）。
    pub artifact_frac: f64,
    pub mean_sqi: f32,
    /// 距本表首行的时长（小时）。
    pub hours_since_start: f64,
    /// 该分钟**逐拍瞬时 HR** 的 5% 分位（`np.percentile` 线性插值口径）。
    ///
    /// 与 `min_hr`/`max_hr` 同源（桶内所有有限 RR 的 `60000/rr`，含非 NN），
    /// **不是**新口径：只是比 min/max 稳得多的下沿/上沿参考。留的峰会被 min_hr
    /// 直接反映成"异常低的下限"，而 p05 天然免疫 1–2 个孤立极端拍。
    pub hr_p05: f32,
    /// 该分钟逐拍瞬时 HR 的 95% 分位。
    pub hr_p95: f32,
}

/// `hrv_5min` 一行。列顺序 = `data/metrics/hrv_5min` 的物理列顺序。
#[derive(Clone, Debug, Default)]
pub struct Hrv5MinRow {
    /// 5 分钟窗起点（Unix ms，UTC）。
    pub ts_ms: i64,
    pub n_beats: i64,
    pub n_nn: i64,
    pub mean_sqi: f64,
    pub artifact_frac: f64,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub sdnn: Option<f64>,
    pub rmssd: Option<f64>,
    /// 平均 NN（ms）；注意 Python 侧键名是 `mean_rr`。
    pub mean_nn: Option<f64>,
    pub pnn50: Option<f64>,
    pub sd1: Option<f64>,
    pub sd2: Option<f64>,
    pub sd1_sd2: Option<f64>,
    pub poincare_ellipse_area: Option<f64>,
    pub dfa_a1: Option<f64>,
    pub dfa_a2: Option<f64>,
    pub dc_ms: Option<f64>,
    pub ac_ms: Option<f64>,
    /// §8：暂 NULL（PRSA 锚点数属探索性指标）。
    pub prsa_n_anchor: Option<i64>,
    pub tp_ms2: Option<f64>,
    /// §8：暂 NULL（5 min 窗上算 ULF 是伪精度）。
    pub ulf_ms2: Option<i32>,
    pub vlf_ms2: Option<f64>,
    pub lf_ms2: Option<f64>,
    pub hf_ms2: Option<f64>,
    pub lf_nu: Option<f64>,
    pub hf_nu: Option<f64>,
    pub lf_hf: Option<f64>,
    /// §8：暂 NULL。
    pub f_slope: Option<f64>,
    /// §8：暂 NULL。
    pub sampen: Option<f64>,
    /// §8：暂 NULL。
    pub pip: Option<f64>,
    /// §8：暂 NULL。
    pub ials: Option<f64>,
    /// §8：暂 NULL。
    pub pss: Option<f64>,
    /// §8：暂 NULL。
    pub pas: Option<f64>,
    /// §8：暂 NULL。
    pub dr2: Option<i64>,
    /// §8：暂 NULL。
    pub dr4: Option<i64>,
    /// §8：暂 NULL。
    pub dr8: Option<i64>,
    pub usable: bool,
}

/// `hourly` 一行。列顺序 = `data/metrics/hourly` 的物理列顺序。
#[derive(Clone, Debug, Default)]
pub struct HourlyRow {
    /// 小时起点（Unix ms，UTC）。
    pub hour_ts_ms: i64,
    pub n_beats: i64,
    pub mean_hr: f64,
    pub min_hr: f64,
    pub max_hr: f64,
    pub mean_sqi: f64,
    pub artifact_frac: f64,
    /// 呼吸率（EDR）：需要回读 L0，MVP NULL。
    pub rsp_bpm: Option<f64>,
    pub rsp_sd_bpm: Option<f64>,
    pub rsp_cycle_s: Option<f64>,
    pub n_breath: Option<i32>,
    pub rsp_band_frac: Option<f64>,
    pub sdnn: Option<f64>,
    pub rmssd: Option<f64>,
    pub pnn50: Option<f64>,
    pub hti: Option<f64>,
    pub tinn: Option<f64>,
    pub tachycardia_burden_pct: Option<f64>,
    pub bradycardia_burden_pct: Option<f64>,
    /// 宽松档 RR 候选（`metrics.event_metrics` 口径，非 L1 形态学早搏）。
    pub ectopic_burden_pct: Option<f64>,
    /// 同上（RR 候选口径）。
    pub ectopic_per_hour: Option<f64>,
    /// RR>2 s 的**事实**计数（不解释）。
    pub rr_gt2s_count: i64,
    /// 扣除 `missed_beat_suspect` 后的停搏**候选**数。
    pub pause_count_gt2s: i64,
    pub pause_count_gt3s: i64,
    pub missed_beat_suspect_count: i64,
    /// 依赖 L1 早搏 mask：计数类按裁决填 0。
    pub couplets: i64,
    pub triplets: i64,
    pub nsvt: i64,
    pub bigeminy_runs: i64,
    /// 率值类：无 mask ⇒ NULL。
    pub pvc_burden_pct: Option<f64>,
    pub pac_burden_pct: Option<f64>,
    /// §8：hourly 的 `irregular_*` 写 NULL（只有 `record_summary` 有值）。
    pub irregular_burden_pct: Option<f64>,
    pub irregular_window_count: Option<i64>,
    pub irregular_window_total: Option<i64>,
    pub ectopic_count: i64,
    pub ectopic_reliable_count: i64,
    pub pvc_like_count: i64,
    pub pac_like_count: i64,
    /// HRT：记录级指标，小时窗达不到样本量 ⇒ NULL。
    pub n_vpcs: Option<i32>,
    pub to_pct: Option<i32>,
    pub ts_ms_per_beat: Option<i32>,
    pub tt: Option<i32>,
    pub hrt_class: Option<i32>,
    pub hrt_usable: Option<i32>,
}

/// `record_summary` 一行。列顺序 = `data/metrics/record_summary` 的物理列顺序。
#[derive(Clone, Debug, Default)]
pub struct RecordSummaryRow {
    /// 首个 R 峰（Unix ms，UTC）。
    pub t0_ms: i64,
    /// 末个 R 峰（Unix ms，UTC）。
    pub t_end_ms: i64,
    pub duration_h: f64,
    pub n_beats: i64,
    pub n_nn: i64,
    pub nn_pct: f64,
    pub mean_hr: f64,
    pub min_hr: f64,
    pub max_hr: f64,
    pub mean_sqi: f64,
    pub sdnn_record: Option<f64>,
    pub rmssd_record: Option<f64>,
    pub pnn50_record: Option<f64>,
    pub hti_record: Option<f64>,
    pub sd1_record: Option<f64>,
    pub sd2_record: Option<f64>,
    pub sdann: Option<f64>,
    pub sdnn_index: Option<f64>,
    pub n_5min_segments: Option<i64>,
    pub tp_ms2: Option<f64>,
    /// §8：暂 NULL（探索性指标）。
    pub ulf_ms2: Option<f64>,
    pub vlf_ms2: Option<f64>,
    pub lf_ms2: Option<f64>,
    pub hf_ms2: Option<f64>,
    pub lf_nu: Option<f64>,
    pub hf_nu: Option<f64>,
    pub lf_hf: Option<f64>,
    /// §8：暂 NULL。
    pub f_slope: Option<f64>,
    /// §8：暂 NULL。
    pub sampen: Option<f64>,
    /// §8：暂 NULL。
    pub pip: Option<f64>,
    /// §8：暂 NULL。
    pub ials: Option<f64>,
    /// §8：暂 NULL。
    pub pss: Option<f64>,
    /// §8：暂 NULL。
    pub pas: Option<f64>,
    /// §8：暂 NULL。
    pub dr2: Option<i64>,
    /// §8：暂 NULL。
    pub dr4: Option<i64>,
    /// §8：暂 NULL。
    pub dr8: Option<i64>,
    /// HRT：记录级可算，但属 `hrt` 富化层 ⇒ NULL。
    pub n_vpcs: Option<i64>,
    pub to_pct: Option<f64>,
    pub ts_ms_per_beat: Option<f64>,
    pub tt: Option<f64>,
    pub hrt_class: Option<i64>,
    pub hrt_usable: Option<bool>,
    /// 早搏 mask 相关：计数类填 0。
    pub couplets: i64,
    pub triplets: i64,
    pub nsvt: i64,
    pub bigeminy_runs: i64,
    /// 率值类：NULL。
    pub pvc_burden_pct: Option<f64>,
    pub pac_burden_pct: Option<f64>,
    pub irregular_burden_pct: Option<f64>,
    pub irregular_window_count: Option<i64>,
    pub irregular_window_total: Option<i64>,
    pub ectopic_count: i64,
    pub ectopic_per_hour: Option<f64>,
    pub pvc_like_count: i64,
    pub pac_like_count: i64,
    pub ectopic_reliable_count: i64,
    pub usable_hours: f64,
    pub n_hrv_windows: i64,
}

/// 四张指标表的行集合。
#[derive(Clone, Debug, Default)]
pub struct MetricsTables {
    pub hr_1min: Vec<Hr1MinRow>,
    pub hrv_5min: Vec<Hrv5MinRow>,
    pub hourly: Vec<HourlyRow>,
    pub record_summary: Vec<RecordSummaryRow>,
}

/// 指标表的公式版本（写进每行的 `formula_version`）。
pub const FORMULA_VERSION: &str = METRICS_VERSION;

// ---------------------------------------------------------------------------
// 基础统计（逐位对齐 numpy）
// ---------------------------------------------------------------------------

/// 算术平均（输入已保证有限；空输入返回 NaN）。
fn mean(x: &[f64]) -> f64 {
    if x.is_empty() {
        return f64::NAN;
    }
    let mut s = 0.0;
    for &v in x {
        s += v;
    }
    s / x.len() as f64
}

/// `np.percentile(x, q)`（默认 `method="linear"`：秩 `q/100*(n-1)` 上线性插值）。
///
/// `hr_1min.hr_p05/hr_p95` 用的是这个口径，必须与 Python 侧
/// `np.percentile(hr, 5)` / `np.percentile(hr, 95)` 逐位可对账。
fn percentile(x: &[f64], q: f64) -> f64 {
    let n = x.len();
    if n == 0 {
        return f64::NAN;
    }
    if n == 1 {
        return x[0];
    }
    let mut v = x.to_vec();
    v.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let rank = (q / 100.0) * (n - 1) as f64;
    let lo = rank.floor() as usize;
    let hi = rank.ceil() as usize;
    if lo == hi {
        v[lo.min(n - 1)]
    } else {
        v[lo] + (rank - lo as f64) * (v[hi.min(n - 1)] - v[lo])
    }
}

/// 样本标准差（`np.std(x, ddof=1)`）。
fn std_ddof1(x: &[f64]) -> f64 {
    let n = x.len();
    if n < 2 {
        return f64::NAN;
    }
    let m = mean(x);
    let mut ss = 0.0;
    for &v in x {
        let d = v - m;
        ss += d * d;
    }
    (ss / (n - 1) as f64).sqrt()
}

/// 总体方差（`np.var(x, ddof=1)` 的平方，单独保留避免开方再平方的误差）。
fn var_ddof1(x: &[f64]) -> f64 {
    let n = x.len();
    if n < 2 {
        return f64::NAN;
    }
    let m = mean(x);
    let mut ss = 0.0;
    for &v in x {
        let d = v - m;
        ss += d * d;
    }
    ss / (n - 1) as f64
}

/// 相邻差（`np.diff`）。
fn diff(x: &[f64]) -> Vec<f64> {
    if x.len() < 2 {
        return Vec::new();
    }
    x.windows(2).map(|w| w[1] - w[0]).collect()
}

/// 取所有有限值。
fn finite_values(x: &[f64]) -> Vec<f64> {
    x.iter().copied().filter(|v| v.is_finite()).collect()
}

/// `metrics.rolling_median`：窗口 31，边界用边缘值填充（不是补零）。
pub fn rolling_median(x: &[f64], w: usize) -> Vec<f64> {
    let n = x.len();
    if n == 0 {
        return Vec::new();
    }
    if n < w {
        let mut s = x.to_vec();
        s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let m = if n % 2 == 1 {
            s[n / 2]
        } else {
            0.5 * (s[n / 2 - 1] + s[n / 2])
        };
        return vec![m; n];
    }
    let pad = w / 2;
    let mut out = Vec::with_capacity(n);
    let mut buf: Vec<f64> = Vec::with_capacity(w);
    for i in 0..n {
        buf.clear();
        for k in 0..w {
            let idx = (i + k) as isize - pad as isize;
            let idx = idx.clamp(0, (n - 1) as isize) as usize;
            buf.push(x[idx]);
        }
        buf.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        out.push(if w % 2 == 1 {
            buf[w / 2]
        } else {
            0.5 * (buf[w / 2 - 1] + buf[w / 2])
        });
    }
    out
}

/// `np.histogram(x, bins)`：bins 为 bin 边界（长度 m ⇒ m−1 个 bin，右开、最后一个右闭）。
fn histogram(x: &[f64], bins: &[f64]) -> Vec<f64> {
    let nb = bins.len().saturating_sub(1);
    let mut counts = vec![0.0; nb];
    if nb == 0 {
        return counts;
    }
    let interior = &bins[1..bins.len() - 1];
    for &v in x {
        // np.searchsorted(interior, v, side='right')
        let idx = interior.partition_point(|&e| e <= v);
        if idx < nb {
            counts[idx] += 1.0;
        }
    }
    counts
}

/// `np.arange(start, stop, step)`（正步长，左闭右开）。
fn arange(start: f64, stop: f64, step: f64) -> Vec<f64> {
    let mut out = Vec::new();
    if step <= 0.0 {
        return out;
    }
    let mut i = 0usize;
    loop {
        let v = start + i as f64 * step;
        if v >= stop {
            break;
        }
        out.push(v);
        i += 1;
    }
    out
}

/// 最小二乘直线斜率（`np.polyfit(x, y, 1)[0]`）。
fn polyfit_slope(x: &[f64], y: &[f64]) -> f64 {
    let n = x.len() as f64;
    let mut sx = 0.0;
    let mut sy = 0.0;
    let mut sxx = 0.0;
    let mut sxy = 0.0;
    for i in 0..x.len() {
        sx += x[i];
        sy += y[i];
        sxx += x[i] * x[i];
        sxy += x[i] * y[i];
    }
    let den = n * sxx - sx * sx;
    if den == 0.0 {
        return f64::NAN;
    }
    (n * sxy - sx * sy) / den
}

// ---------------------------------------------------------------------------
// 时域 / 几何法 / 非线性
// ---------------------------------------------------------------------------

/// `metrics.time_domain` 里 MVP 需要的标量。
#[derive(Clone, Debug, Default)]
pub struct TimeDomain {
    pub mean_rr: Option<f64>,
    pub sdnn: Option<f64>,
    pub rmssd: Option<f64>,
    pub pnn50: Option<f64>,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
}

/// HRV 时域指标（`nn` 必须已按 NN 过滤）。
pub fn time_domain(nn: &[f64]) -> TimeDomain {
    let nn = finite_values(nn);
    if nn.len() < MIN_NN_TIME_DOMAIN {
        return TimeDomain::default();
    }
    let d = diff(&nn);
    let hr: Vec<f64> = nn.iter().map(|&v| 60_000.0 / v).collect();
    let nn50 = d.iter().filter(|v| v.abs() > 50.0).count();
    TimeDomain {
        mean_rr: Some(mean(&nn)),
        sdnn: Some(std_ddof1(&nn)),
        rmssd: Some((mean(&d.iter().map(|v| v * v).collect::<Vec<_>>())).sqrt()),
        pnn50: Some(100.0 * nn50 as f64 / d.len() as f64),
        mean_hr: Some(mean(&hr)),
        min_hr: Some(hr.iter().copied().fold(f64::INFINITY, f64::min)),
        max_hr: Some(hr.iter().copied().fold(f64::NEG_INFINITY, f64::max)),
    }
}

/// `metrics.hrv_triangular_index`：`n / hist.max()`（bin = 1000/128 ms）。
pub fn hrv_triangular_index(nn: &[f64]) -> Option<f64> {
    let nn = finite_values(nn);
    if nn.len() < 2 {
        return None;
    }
    let min = nn.iter().copied().fold(f64::INFINITY, f64::min);
    let max = nn.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let bins = arange(min, max + HTI_BIN_MS, HTI_BIN_MS);
    if bins.len() < 3 {
        return None;
    }
    let hist = histogram(&nn, &bins);
    let peak = hist.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if peak > 0.0 {
        Some(nn.len() as f64 / peak)
    } else {
        None
    }
}

/// `metrics.tinn`：RR 直方图的最小二乘三角插值底宽（ms）。
pub fn tinn(nn: &[f64]) -> Option<f64> {
    let nn = finite_values(nn);
    if nn.len() < 20 {
        return None;
    }
    let min = nn.iter().copied().fold(f64::INFINITY, f64::min);
    let max = nn.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let bins = arange(min, max + HTI_BIN_MS, HTI_BIN_MS);
    if bins.len() < 5 {
        return None;
    }
    let hist = histogram(&nn, &bins);
    let n_bins = hist.len();
    let mut x_mode = 0usize;
    for (i, &v) in hist.iter().enumerate() {
        if v > hist[x_mode] {
            x_mode = i;
        }
    }
    if x_mode == 0 || x_mode == n_bins - 1 {
        return None;
    }
    let h_mode = hist[x_mode];
    let mut best: Option<(f64, usize, usize)> = None;
    for nleft in 0..=x_mode {
        for mright in x_mode..n_bins {
            let mut tri = vec![0.0f64; n_bins];
            if x_mode > nleft {
                let k = (x_mode - nleft) as f64;
                for j in 0..(x_mode + 1 - nleft) {
                    tri[nleft + j] = h_mode * (j as f64) / k;
                }
            } else {
                tri[x_mode] = h_mode;
            }
            if mright > x_mode {
                let m = (mright - x_mode) as f64;
                for t in 0..(mright + 1 - x_mode) {
                    tri[x_mode + t] = h_mode * ((mright - x_mode - t) as f64) / m;
                }
            }
            let mut err = 0.0;
            for i in 0..n_bins {
                let d = hist[i] - tri[i];
                err += d * d;
            }
            if best.map_or(true, |(e, _, _)| err < e) {
                best = Some((err, nleft, mright));
            }
        }
    }
    let (_, nleft, mright) = best?;
    Some((mright - nleft) as f64 * HTI_BIN_MS)
}

/// `metrics.poincare`：SD1 / SD2 / 比值 / 椭圆面积。
#[derive(Clone, Debug, Default)]
pub struct Poincare {
    pub sd1: Option<f64>,
    pub sd2: Option<f64>,
    pub sd1_sd2: Option<f64>,
    pub area: Option<f64>,
}

/// Poincaré 指标（`nn` 至少 3 拍）。
pub fn poincare(nn: &[f64]) -> Poincare {
    let nn = finite_values(nn);
    if nn.len() < 3 {
        return Poincare::default();
    }
    let x = &nn[..nn.len() - 1];
    let y = &nn[1..];
    let d: Vec<f64> = x.iter().zip(y).map(|(a, b)| a - b).collect();
    // sd1 = sqrt(0.5) * std(x - y, ddof=1)（与 metrics.poincare 一致）
    let sd1 = (0.5f64).sqrt() * std_ddof1(&d);
    let v = 2.0 * var_ddof1(x) - 0.5 * var_ddof1(&d);
    let sd2 = if v >= 0.0 { v.sqrt() } else { f64::NAN };
    let sd1_sd2 = if sd2 > 0.0 { Some(sd1 / sd2) } else { None };
    Poincare {
        sd1: Some(sd1),
        sd2: Some(sd2),
        sd1_sd2,
        area: Some(std::f64::consts::PI * sd1 * sd2),
    }
}

/// `features._dfa_alpha`：在给定尺度上对累积离差序列做双对数斜率拟合。
fn dfa_alpha(y: &[f64], scales: impl Iterator<Item = usize>) -> Option<f64> {
    let n = y.len();
    let mut fs: Vec<f64> = Vec::new();
    let mut ss: Vec<f64> = Vec::new();
    for s in scales {
        let nseg = n / s;
        if s < 4 || nseg < 2 {
            continue;
        }
        // x = 0..s-1 上的最小二乘直线，残差平方均值。
        let xbar = (s as f64 - 1.0) / 2.0;
        let mut sxx = 0.0;
        for i in 0..s {
            let d = i as f64 - xbar;
            sxx += d * d;
        }
        let mut resid_sum = 0.0;
        for seg in 0..nseg {
            let vals = &y[seg * s..(seg + 1) * s];
            let ybar = mean(vals);
            let mut sxy = 0.0;
            for i in 0..s {
                sxy += (i as f64 - xbar) * (vals[i] - ybar);
            }
            let b = sxy / sxx;
            let a = ybar - b * xbar;
            let mut rss = 0.0;
            for i in 0..s {
                let e = vals[i] - (a + b * i as f64);
                rss += e * e;
            }
            resid_sum += rss / s as f64;
        }
        let f = (resid_sum / nseg as f64).sqrt();
        if f > 0.0 {
            fs.push(f);
            ss.push(s as f64);
        }
    }
    if fs.len() < 3 {
        return None;
    }
    let lx: Vec<f64> = ss.iter().map(|v| v.ln()).collect();
    let ly: Vec<f64> = fs.iter().map(|v| v.ln()).collect();
    Some(polyfit_slope(&lx, &ly))
}

/// `features.dfa`：DFA α1（4–16 拍）与 α2（16–64 拍，步长 4）。
pub fn dfa(nn: &[f64]) -> (Option<f64>, Option<f64>) {
    let nn = finite_values(nn);
    if nn.len() < 100 {
        return (None, None);
    }
    let m = mean(&nn);
    let mut y = Vec::with_capacity(nn.len());
    let mut acc = 0.0;
    for &v in &nn {
        acc += v - m;
        y.push(acc);
    }
    let a1 = dfa_alpha(&y, DFA_A1_SCALES.0..=DFA_A1_SCALES.1);
    let a2 = dfa_alpha(&y, (DFA_A2_SCALES.0..=DFA_A2_SCALES.1).step_by(4));
    (a1, a2)
}

// ---------------------------------------------------------------------------
// 频域：三次样条重采样 + Welch（逐位对齐 scipy）
// ---------------------------------------------------------------------------

/// `spectral.tachogram` 的返回值：规则网格上去均值后的 NN 序列。
pub(crate) fn tachogram(nn: &[f64]) -> Option<Vec<f64>> {
    let nn: Vec<f64> = nn
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .collect();
    if nn.len() < 10 {
        return None;
    }
    let mut t = Vec::with_capacity(nn.len());
    let mut acc = 0.0;
    for &v in &nn {
        acc += v;
        t.push(acc / 1000.0);
    }
    let dur = t[t.len() - 1] - t[0];
    if dur < MIN_MINUTES_FOR_BANDS * 60.0 {
        return None;
    }
    let t0 = t[0];
    for v in t.iter_mut() {
        *v -= t0;
    }
    let step = 1.0 / RESAMPLE_HZ;
    let grid = arange(0.0, t[t.len() - 1], step);
    if grid.len() < 64 {
        return None;
    }
    let y = cubic_spline_eval(&t, &nn, &grid);
    let mut out: Vec<f64> = y.into_iter().collect();
    // scipy 边界外不会出现（grid < t[-1]），仍按 Python 的 nan_to_num 兜底。
    if out.iter().any(|v| !v.is_finite()) {
        let mut finite: Vec<f64> = out.iter().copied().filter(|v| v.is_finite()).collect();
        finite.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let med = if finite.is_empty() {
            0.0
        } else if finite.len() % 2 == 1 {
            finite[finite.len() / 2]
        } else {
            0.5 * (finite[finite.len() / 2 - 1] + finite[finite.len() / 2])
        };
        for v in out.iter_mut() {
            if !v.is_finite() {
                *v = med;
            }
        }
    }
    let m = mean(&out);
    for v in out.iter_mut() {
        *v -= m;
    }
    Some(out)
}

/// 三次样条求值：**not-a-knot** 边界（与 `scipy.interpolate.CubicSpline` 默认一致）。
fn cubic_spline_eval(x: &[f64], y: &[f64], grid: &[f64]) -> Vec<f64> {
    let n = x.len();
    if n < 4 {
        // 退化：线性插值（正式路径不会走到）。
        return grid.iter().map(|&g| linear_interp(x, y, g)).collect();
    }
    let h: Vec<f64> = (0..n - 1).map(|i| x[i + 1] - x[i]).collect();
    // 内部方程右端：rhs[i] = 6*((y[i+1]-y[i])/h[i] - (y[i]-y[i-1])/h[i-1])
    let mut rhs = vec![0.0f64; n];
    for i in 1..=n - 2 {
        rhs[i] = 6.0 * ((y[i + 1] - y[i]) / h[i] - (y[i] - y[i - 1]) / h[i - 1]);
    }
    let m_unknown = n - 2; // 未知量 M[1..=n-2]
    let mut lo = vec![0.0f64; m_unknown];
    let mut di = vec![0.0f64; m_unknown];
    let mut up = vec![0.0f64; m_unknown];
    let mut b = vec![0.0f64; m_unknown];
    for i in 1..=n - 2 {
        let k = i - 1;
        lo[k] = if i > 1 { h[i - 1] } else { 0.0 };
        di[k] = 2.0 * (h[i - 1] + h[i]);
        up[k] = if i < n - 2 { h[i] } else { 0.0 };
        b[k] = rhs[i];
    }
    // 左 not-a-knot：h1*M0 - (h0+h1)*M1 + h0*M2 = 0 ⇒ 消去 M0
    {
        let h0 = h[0];
        let h1 = h[1];
        di[0] = h0 * (h0 + h1) / h1 + 2.0 * (h0 + h1);
        up[0] = h1 - h0 * h0 / h1;
    }
    // 右 not-a-knot：h[n-2]*M[n-3] - (h[n-3]+h[n-2])*M[n-2] + h[n-3]*M[n-1] = 0 ⇒ 消去 M[n-1]
    {
        let hn3 = h[n - 3]; // h_{n-3}
        let hn2 = h[n - 2]; // h_{n-2}
        let k = m_unknown - 1;
        lo[k] = hn3 - hn2 * hn2 / hn3;
        di[k] = 2.0 * (hn3 + hn2) + hn2 * (hn3 + hn2) / hn3;
        up[k] = 0.0;
    }
    let m_mid = solve_tridiagonal(&lo, &di, &up, &b);
    let mut m = vec![0.0f64; n];
    for i in 1..=n - 2 {
        m[i] = m_mid[i - 1];
    }
    m[0] = ((h[0] + h[1]) * m[1] - h[0] * m[2]) / h[1];
    m[n - 1] = ((h[n - 3] + h[n - 2]) * m[n - 2] - h[n - 2] * m[n - 3]) / h[n - 3];

    let mut out = Vec::with_capacity(grid.len());
    for &g in grid {
        // 找到 g 所在区间 i，使 x[i] <= g < x[i+1]（g == x[n-1] 时取最后一段）
        let i = if g >= x[n - 1] {
            n - 2
        } else {
            let mut lo_i = 0usize;
            let mut hi_i = n - 1;
            while hi_i - lo_i > 1 {
                let mid = (lo_i + hi_i) / 2;
                if x[mid] <= g {
                    lo_i = mid;
                } else {
                    hi_i = mid;
                }
            }
            lo_i
        };
        let hh = h[i];
        let a = (x[i + 1] - g) / hh;
        let bb = (g - x[i]) / hh;
        out.push(
            m[i] * (x[i + 1] - g).powi(3) / (6.0 * hh)
                + m[i + 1] * (g - x[i]).powi(3) / (6.0 * hh)
                + (y[i] - m[i] * hh * hh / 6.0) * a
                + (y[i + 1] - m[i + 1] * hh * hh / 6.0) * bb,
        );
    }
    out
}

fn linear_interp(x: &[f64], y: &[f64], g: f64) -> f64 {
    if g <= x[0] {
        return y[0];
    }
    if g >= x[x.len() - 1] {
        return y[y.len() - 1];
    }
    let mut i = 0usize;
    while i + 1 < x.len() && x[i + 1] <= g {
        i += 1;
    }
    let w = (g - x[i]) / (x[i + 1] - x[i]);
    y[i] * (1.0 - w) + y[i + 1] * w
}

/// Thomas 算法解三对角方程（`lo[0]`/`up[last]` 必须为 0）。
fn solve_tridiagonal(lo: &[f64], di: &[f64], up: &[f64], b: &[f64]) -> Vec<f64> {
    let n = di.len();
    let mut c = vec![0.0f64; n];
    let mut d = vec![0.0f64; n];
    c[0] = up[0] / di[0];
    d[0] = b[0] / di[0];
    for i in 1..n {
        let den = di[i] - lo[i] * c[i - 1];
        c[i] = if i + 1 < n { up[i] / den } else { 0.0 };
        d[i] = (b[i] - lo[i] * d[i - 1]) / den;
    }
    let mut x = vec![0.0f64; n];
    x[n - 1] = d[n - 1];
    for i in (0..n - 1).rev() {
        x[i] = d[i] - c[i] * x[i + 1];
    }
    x
}

/// 原地复数 FFT：长度为 2 的幂时用 radix-2，否则退化为 O(n²) DFT（n≤1024，够用）。
fn fft(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    if n <= 1 {
        return;
    }
    if n.is_power_of_two() {
        // 位反转置换
        let mut j = 0usize;
        for i in 1..n {
            let mut bit = n >> 1;
            while j & bit != 0 {
                j ^= bit;
                bit >>= 1;
            }
            j |= bit;
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut len = 2usize;
        while len <= n {
            let ang = -2.0 * std::f64::consts::PI / len as f64;
            let wlen_re = ang.cos();
            let wlen_im = ang.sin();
            let mut i = 0usize;
            while i < n {
                let mut wr = 1.0f64;
                let mut wi = 0.0f64;
                for k in 0..len / 2 {
                    let ur = re[i + k];
                    let ui = im[i + k];
                    let vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
                    let vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
                    re[i + k] = ur + vr;
                    im[i + k] = ui + vi;
                    re[i + k + len / 2] = ur - vr;
                    im[i + k + len / 2] = ui - vi;
                    let nwr = wr * wlen_re - wi * wlen_im;
                    wi = wr * wlen_im + wi * wlen_re;
                    wr = nwr;
                }
                i += len;
            }
            len <<= 1;
        }
    } else {
        let src_re = re.to_vec();
        let src_im = im.to_vec();
        for k in 0..n {
            let mut sr = 0.0;
            let mut si = 0.0;
            for t in 0..n {
                let ang = -2.0 * std::f64::consts::PI * (k as f64) * (t as f64) / n as f64;
                let (s, c) = ang.sin_cos();
                sr += src_re[t] * c - src_im[t] * s;
                si += src_re[t] * s + src_im[t] * c;
            }
            re[k] = sr;
            im[k] = si;
        }
    }
}

/// `scipy.signal.welch(y, fs, nperseg, window='hann', detrend='constant',
/// scaling='density', average='mean')` 的单边功率谱密度。
pub(crate) fn welch_density(y: &[f64], fs: f64, nperseg: usize) -> Option<(Vec<f64>, Vec<f64>)> {
    let n = y.len();
    if n == 0 {
        return None;
    }
    let nper = nperseg.min(n);
    if nper < 2 {
        return None;
    }
    let noverlap = nper / 2;
    let nstep = nper - noverlap;
    let nseg = (n - noverlap) / nstep;
    if nseg == 0 {
        return None;
    }
    // 周期 Hann 窗（scipy get_window('hann', N, fftbins=True)）
    let mut w = vec![0.0f64; nper];
    let mut wss = 0.0;
    for i in 0..nper {
        let v = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / nper as f64).cos();
        w[i] = v;
        wss += v * v;
    }
    let scale = 1.0 / (fs * wss);
    let half = nper / 2;
    let nfreq = half + 1;
    let mut pxx = vec![0.0f64; nfreq];
    let mut re = vec![0.0f64; nper];
    let mut im = vec![0.0f64; nper];
    for seg in 0..nseg {
        let start = seg * nstep;
        let seg_y = &y[start..start + nper];
        let m = mean(seg_y);
        for i in 0..nper {
            re[i] = (seg_y[i] - m) * w[i];
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let mut k = 0usize;
        while k < nfreq {
            let p = (re[k] * re[k] + im[k] * im[k]) * scale;
            // 单边谱：除 DC 与 Nyquist 外乘 2
            let double = if nper % 2 == 0 {
                k != 0 && k != half
            } else {
                k != 0
            };
            pxx[k] += if double { 2.0 * p } else { p };
            k += 1;
        }
    }
    for v in pxx.iter_mut() {
        *v /= nseg as f64;
    }
    let freqs: Vec<f64> = (0..nfreq).map(|k| k as f64 * fs / nper as f64).collect();
    Some((freqs, pxx))
}

/// 频带功率（ms²）与 Task Force 归一化单位。
#[derive(Clone, Copy, Debug, Default)]
pub struct BandPowers {
    pub tp: f64,
    pub vlf: f64,
    pub lf: f64,
    pub hf: f64,
    pub lf_nu: Option<f64>,
    pub hf_nu: Option<f64>,
    pub lf_hf: Option<f64>,
}

/// `spectral.band_powers` 的 MVP 子集（不含 f_slope / ulf 输出）。
pub fn band_powers(nn: &[f64]) -> Option<BandPowers> {
    let nn: Vec<f64> = nn
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .collect();
    if nn.len() < 10 {
        return None;
    }
    let y = tachogram(&nn)?;
    let nper = ((WELCH_NPERSEG_S * RESAMPLE_HZ).round() as usize).min(y.len());
    let nper = nper.max(64);
    let (f, p) = welch_density(&y, RESAMPLE_HZ, nper)?;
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
    let ulf = power(0.0, BAND_VLF.0);
    let vlf = power(BAND_VLF.0, BAND_VLF.1);
    let lf = power(BAND_LF.0, BAND_LF.1);
    let hf = power(BAND_HF.0, BAND_HF.1);
    let tp = ulf + vlf + lf + hf;
    let lf_hf_sum = lf + hf;
    let (lf_nu, hf_nu) = if lf_hf_sum > 0.0 {
        (
            Some(100.0 * lf / lf_hf_sum),
            Some(100.0 * hf / lf_hf_sum),
        )
    } else {
        (None, None)
    };
    Some(BandPowers {
        tp,
        vlf,
        lf,
        hf,
        lf_nu,
        hf_nu,
        lf_hf: if hf > 0.0 { Some(lf / hf) } else { None },
    })
}

// ---------------------------------------------------------------------------
// PRSA / DC / AC
// ---------------------------------------------------------------------------

/// `dc_hrt.prsa`：相位整流信号平均，返回 `(curve, n_anchors)`。
/// `curve[k+L]` 对应 k=−L..L；`valid` 即 NN 掩码。
pub fn prsa(rr: &[f64], valid: &[bool], decel: bool) -> (Option<Vec<f64>>, usize) {
    let n = rr.len();
    let l = PRSA_L;
    if n < 2 * l + 1 || valid.len() != n {
        return (None, 0);
    }
    let mut cond = vec![false; n];
    for i in 1..n {
        cond[i] = if decel { rr[i] > rr[i - 1] } else { rr[i] < rr[i - 1] };
        cond[i] &= valid[i];
    }
    let mut idx: Vec<usize> = (0..n).filter(|&i| cond[i] && i >= l && i < n - l).collect();
    idx.retain(|&i| valid[i - l..=i + l].iter().all(|&v| v));
    if idx.is_empty() {
        return (None, 0);
    }
    let mut curve = vec![0.0f64; 2 * l + 1];
    for &i in &idx {
        for k in 0..2 * l + 1 {
            curve[k] += rr[i - l + k];
        }
    }
    for v in curve.iter_mut() {
        *v /= idx.len() as f64;
    }
    (Some(curve), idx.len())
}

/// `dc_hrt.dc_from_curve`。
pub fn dc_from_curve(curve: &[f64]) -> f64 {
    let l = PRSA_L;
    (curve[l] + curve[l + 1] - curve[l - 1] - curve[l - 2]) / 4.0
}

/// `dc_hrt.ac_from_curve`。
pub fn ac_from_curve(curve: &[f64]) -> f64 {
    let l = PRSA_L;
    (curve[l - 1] + curve[l - 2] - curve[l] - curve[l + 1]) / 4.0
}

// ---------------------------------------------------------------------------
// 事件负荷（`metrics.event_metrics` 的 MVP 子集）
// ---------------------------------------------------------------------------

/// 事件/负荷指标。
#[derive(Clone, Debug, Default)]
pub struct EventMetrics {
    pub tachycardia_burden_pct: Option<f64>,
    pub bradycardia_burden_pct: Option<f64>,
    /// 纯 RR>2 s 的事实计数（Python 里叫 `pause_count_gt2s`）。
    pub rr_gt2s_count: i64,
    pub pause_count_gt3s: i64,
    pub ectopic_candidate_count: i64,
    pub ectopic_burden_pct: Option<f64>,
    pub ectopic_per_hour: Option<f64>,
    pub irregular_burden_pct: Option<f64>,
    pub irregular_window_count: i64,
    pub irregular_window_total: i64,
}

/// `metrics.burden_pct`：时间加权占比（%）。
fn burden_pct(rr: &[f64], mask: &[bool]) -> Option<f64> {
    if rr.is_empty() {
        return None;
    }
    let total: f64 = rr.iter().sum();
    if total <= 0.0 {
        return None;
    }
    let mut hit = 0.0;
    for i in 0..rr.len() {
        if mask[i] {
            hit += rr[i];
        }
    }
    Some(100.0 * hit / total)
}

/// `metrics.is_ectopic_candidate`：宽松档 RR 候选（0.85 / 1.10）。
pub fn is_ectopic_candidate(rr: &[f64]) -> Vec<bool> {
    let n = rr.len();
    let mut m = vec![false; n];
    if n < 3 {
        return m;
    }
    let med = rolling_median(rr, MEDIAN_WIN);
    for i in 0..n - 1 {
        m[i] = rr[i] < ECTOPIC_SHORT * med[i] && rr[i + 1] > ECTOPIC_LONG * med[i];
    }
    m
}

/// `metrics.event_metrics`（MVP 子集：tachy/brady 负荷、停搏事实、早搏候选、不规则）。
pub fn event_metrics(rr: &[f64], t_sec: &[f64]) -> EventMetrics {
    let mut out = EventMetrics::default();
    if rr.is_empty() {
        return out;
    }
    let hr: Vec<f64> = rr.iter().map(|&v| 60_000.0 / v).collect();
    let tachy: Vec<bool> = hr.iter().map(|&v| v > TACHY_BPM).collect();
    let brady: Vec<bool> = hr.iter().map(|&v| v < BRADY_BPM).collect();
    out.tachycardia_burden_pct = burden_pct(rr, &tachy);
    out.bradycardia_burden_pct = burden_pct(rr, &brady);
    out.rr_gt2s_count = rr.iter().filter(|&&v| v > PAUSE_MS).count() as i64;
    out.pause_count_gt3s = rr.iter().filter(|&&v| v > PAUSE_STRICT_MS).count() as i64;
    let ect = is_ectopic_candidate(rr);
    out.ectopic_candidate_count = ect.iter().filter(|&&v| v).count() as i64;
    out.ectopic_burden_pct = burden_pct(rr, &ect);
    let total_ms: f64 = rr.iter().sum();
    let hours = total_ms / 3_600_000.0;
    out.ectopic_per_hour = if hours > 0.0 {
        Some(out.ectopic_candidate_count as f64 / hours)
    } else {
        None
    };
    // 不规则负荷：30 s 窗
    if rr.len() >= IRREG_MIN_BEATS && t_sec.len() == rr.len() {
        // 原来是「对每个窗口都全表扫一遍」（2880 窗 × 109k 拍 ≈ 3.1 亿次迭代 + 每窗一次
        // 分配），实测 108 ms。改成**一趟分组**（BTreeMap 按窗键升序），
        // 每个窗口拿到的 rr 序列与原来 filter 出来的完全一致（同一顺序、同一元素）→ 结果逐位相同。
        let mut groups: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
        for i in 0..rr.len() {
            let s = (t_sec[i] / IRREG_WINDOW_S).floor() as i64;
            groups.entry(s).or_default().push(rr[i]);
        }
        let mut n_win = 0i64;
        let mut irreg = 0i64;
        for (_s, v) in groups {
            if v.len() < IRREG_MIN_BEATS {
                continue;
            }
            n_win += 1;
            let d = diff(&v);
            let pnn50 = if d.is_empty() {
                0.0
            } else {
                let c = d.iter().filter(|x| x.abs() > 50.0).count();
                100.0 * c as f64 / d.len() as f64
            };
            let cv = if v.len() > 1 {
                100.0 * std_ddof1(&v) / mean(&v)
            } else {
                0.0
            };
            if pnn50 >= IRREG_PNN50 && cv >= IRREG_CV {
                irreg += 1;
            }
        }
        out.irregular_burden_pct = if n_win > 0 {
            Some(100.0 * irreg as f64 / n_win as f64)
        } else {
            None
        };
        out.irregular_window_count = irreg;
        out.irregular_window_total = n_win;
    }
    out
}

// ---------------------------------------------------------------------------
// 分桶
// ---------------------------------------------------------------------------

/// 按时间桶聚合（桶键单调递增，桶内保持原顺序）。
struct Bucket<'a> {
    key: i64,
    beats: Vec<&'a Beat>,
}

fn bucket_beats<'a>(beats: &[&'a Beat], win_ms: i64) -> Vec<Bucket<'a>> {
    let mut map: BTreeMap<i64, Vec<&'a Beat>> = BTreeMap::new();
    for &b in beats {
        let key = b.r_peak_ts_ms.div_euclid(win_ms) * win_ms;
        map.entry(key).or_default().push(b);
    }
    map.into_iter()
        .map(|(key, beats)| Bucket { key, beats })
        .collect()
}

#[inline]
fn rr_of(beats: &[&Beat]) -> Vec<f64> {
    beats.iter().map(|b| b.rr_ms as f64).collect()
}

#[inline]
fn nn_of(beats: &[&Beat]) -> Vec<f64> {
    beats
        .iter()
        .filter(|b| b.is_nn)
        .map(|b| b.rr_ms as f64)
        .collect()
}

// ---------------------------------------------------------------------------
// 四张表
// ---------------------------------------------------------------------------

fn build_hr_1min(beats: &[&Beat]) -> Vec<Hr1MinRow> {
    let mut rows: Vec<Hr1MinRow> = Vec::new();
    if beats.is_empty() {
        return rows;
    }
    let groups = bucket_beats(beats, HR_WIN_MS);
    let first_ts = groups[0].key;
    for g in groups {
        let rr = rr_of(&g.beats);
        let hr: Vec<f64> = rr.iter().map(|&v| 60_000.0 / v).collect();
        let n = g.beats.len();
        let n_nn = g.beats.iter().filter(|b| b.is_nn).count();
        let q: Vec<f64> = g.beats.iter().map(|b| b.quality as f64).collect();
        rows.push(Hr1MinRow {
            ts_ms: g.key,
            n_beats: n as i64,
            mean_hr: mean(&hr) as f32,
            min_hr: hr.iter().copied().fold(f64::INFINITY, f64::min) as f32,
            max_hr: hr.iter().copied().fold(f64::NEG_INFINITY, f64::max) as f32,
            mean_rr_ms: mean(&rr) as f32,
            artifact_frac: 1.0 - n_nn as f64 / n as f64,
            mean_sqi: mean(&q) as f32,
            hours_since_start: (g.key - first_ts) as f64 / 3_600_000.0,
            // 与 min_hr/max_hr 同源（含非 NN），只是分位口径。
            hr_p05: percentile(&hr, 5.0) as f32,
            hr_p95: percentile(&hr, 95.0) as f32,
        });
    }
    rows
}

fn build_hrv_5min(beats: &[&Beat]) -> Vec<Hrv5MinRow> {
    let mut rows: Vec<Hrv5MinRow> = Vec::new();
    for g in bucket_beats(beats, HRV_WIN_MS) {
        let rr = rr_of(&g.beats);
        let nn = nn_of(&g.beats);
        let n = g.beats.len();
        let n_nn = nn.len();
        let q: Vec<f64> = g.beats.iter().map(|b| b.quality as f64).collect();
        let artifact_frac = 1.0 - n_nn as f64 / n as f64;
        let mut row = Hrv5MinRow {
            ts_ms: g.key,
            n_beats: n as i64,
            n_nn: n_nn as i64,
            mean_sqi: mean(&q),
            artifact_frac,
            usable: n_nn >= MIN_NN_USABLE && artifact_frac < MAX_ARTIFACT_FRAC_USABLE,
            ..Default::default()
        };
        if n_nn >= MIN_NN_HRV {
            let td = time_domain(&nn);
            let hr: Vec<f64> = nn.iter().map(|&v| 60_000.0 / v).collect();
            let pc = poincare(&nn);
            let (a1, a2) = dfa(&nn);
            row.mean_hr = Some(mean(&hr));
            row.min_hr = Some(hr.iter().copied().fold(f64::INFINITY, f64::min));
            row.max_hr = Some(hr.iter().copied().fold(f64::NEG_INFINITY, f64::max));
            row.sdnn = td.sdnn;
            row.rmssd = td.rmssd;
            row.mean_nn = td.mean_rr;
            row.pnn50 = td.pnn50;
            row.sd1 = pc.sd1;
            row.sd2 = pc.sd2;
            row.sd1_sd2 = pc.sd1_sd2;
            row.poincare_ellipse_area = pc.area;
            row.dfa_a1 = a1;
            row.dfa_a2 = a2;
            // DC/AC：锚点用全部 RR，PRSA 窗内必须全是 NN。
            // `prsa_n_anchor` 按 §8 属探索性列 ⇒ 保持 NULL（不写值）。
            let valid: Vec<bool> = g.beats.iter().map(|b| b.is_nn).collect();
            if rr.len() >= 2 * PRSA_L + 5 {
                let (cd, _) = prsa(&rr, &valid, true);
                let (ca, _) = prsa(&rr, &valid, false);
                if let (Some(cd), Some(ca)) = (cd, ca) {
                    row.dc_ms = Some(dc_from_curve(&cd));
                    row.ac_ms = Some(ac_from_curve(&ca));
                }
            }
            if let Some(bp) = band_powers(&nn) {
                row.tp_ms2 = Some(bp.tp);
                row.vlf_ms2 = Some(bp.vlf);
                row.lf_ms2 = Some(bp.lf);
                row.hf_ms2 = Some(bp.hf);
                row.lf_nu = bp.lf_nu;
                row.hf_nu = bp.hf_nu;
                row.lf_hf = bp.lf_hf;
            }
        }
        rows.push(row);
    }
    rows
}

fn build_hourly(beats: &[&Beat]) -> Vec<HourlyRow> {
    let mut rows: Vec<HourlyRow> = Vec::new();
    for g in bucket_beats(beats, HOUR_MS) {
        let rr = rr_of(&g.beats);
        let nn = nn_of(&g.beats);
        let n = g.beats.len();
        let n_nn = nn.len();
        let q: Vec<f64> = g.beats.iter().map(|b| b.quality as f64).collect();
        let hr: Vec<f64> = rr.iter().map(|&v| 60_000.0 / v).collect();
        let mut row = HourlyRow {
            hour_ts_ms: g.key,
            n_beats: n as i64,
            mean_hr: mean(&hr),
            min_hr: hr.iter().copied().fold(f64::INFINITY, f64::min),
            max_hr: hr.iter().copied().fold(f64::NEG_INFINITY, f64::max),
            mean_sqi: mean(&q),
            artifact_frac: 1.0 - n_nn as f64 / n as f64,
            ..Default::default()
        };
        if n_nn >= MIN_NN_HOURLY {
            let td = time_domain(&nn);
            row.sdnn = td.sdnn;
            row.rmssd = td.rmssd;
            row.pnn50 = td.pnn50;
            row.hti = hrv_triangular_index(&nn);
            if n_nn >= MIN_NN_TINN {
                row.tinn = tinn(&nn);
            }
            let t0 = g.beats[0].r_peak_ts_ms;
            let t_sec: Vec<f64> = g
                .beats
                .iter()
                .map(|b| (b.r_peak_ts_ms - t0) as f64 / 1000.0)
                .collect();
            let ev = event_metrics(&rr, &t_sec);
            row.tachycardia_burden_pct = ev.tachycardia_burden_pct;
            row.bradycardia_burden_pct = ev.bradycardia_burden_pct;
            row.ectopic_burden_pct = ev.ectopic_burden_pct;
            row.ectopic_per_hour = ev.ectopic_per_hour;
            // 停搏口径：RR>2 s 是事实；扣掉疑似漏检后才是停搏候选
            let n_miss_gt2s = g
                .beats
                .iter()
                .filter(|b| b.missed_beat_suspect && (b.rr_ms as f64) > PAUSE_MS)
                .count() as i64;
            row.rr_gt2s_count = ev.rr_gt2s_count;
            row.pause_count_gt2s = (ev.rr_gt2s_count - n_miss_gt2s).max(0);
            row.pause_count_gt3s = ev.pause_count_gt3s;
        }
        row.missed_beat_suspect_count = g.beats.iter().filter(|b| b.missed_beat_suspect).count() as i64;
        if g.beats.iter().any(|b| b.artifact_evaluated) {
            let ect_codes: Vec<u8> = g
                .beats
                .iter()
                .map(|b| b.ectopic_class.map(|c| c.as_u8()).unwrap_or(0))
                .collect();
            let pvc_cnt = g
                .beats
                .iter()
                .filter(|b| b.ectopic_class == Some(crate::types::EctopicClass::PvcLike))
                .count() as i64;
            let pac_cnt = g
                .beats
                .iter()
                .filter(|b| b.ectopic_class == Some(crate::types::EctopicClass::PacLike))
                .count() as i64;
            let rel_cnt = g
                .beats
                .iter()
                .filter(|b| b.ectopic_class.is_some() && b.ectopic_reliable == Some(true))
                .count() as i64;
            let ar = crate::daily_support::arrhythmia_patterns(&rr, &ect_codes);
            row.pvc_like_count = pvc_cnt;
            row.pac_like_count = pac_cnt;
            row.ectopic_count = pvc_cnt + pac_cnt;
            row.ectopic_reliable_count = rel_cnt;
            row.couplets = ar.couplets;
            row.triplets = ar.triplets;
            row.nsvt = ar.nsvt.unwrap_or(0);
            row.bigeminy_runs = ar.bigeminy_runs;
            row.pvc_burden_pct = ar.pvc_burden_pct;
            row.pac_burden_pct = ar.pac_burden_pct;
            row.ectopic_burden_pct = match (ar.pvc_burden_pct, ar.pac_burden_pct) {
                (Some(a), Some(b)) => Some(a + b),
                _ => None,
            };
            let tot_h = rr.iter().sum::<f64>() / 3_600_000.0;
            row.ectopic_per_hour = (tot_h > 0.0).then_some(row.ectopic_count as f64 / tot_h);
        }
        rows.push(row);
    }
    rows
}

fn build_record_summary(beats: &[&Beat], hrv: &[Hrv5MinRow]) -> Vec<RecordSummaryRow> {
    if beats.is_empty() {
        return Vec::new();
    }
    let rr = rr_of(beats);
    let nn = nn_of(beats);
    let n = beats.len();
    let n_nn = nn.len();
    let hr: Vec<f64> = rr.iter().map(|&v| 60_000.0 / v).collect();
    let q: Vec<f64> = beats.iter().map(|b| b.quality as f64).collect();
    let t0 = beats.iter().map(|b| b.r_peak_ts_ms).min().unwrap_or(0);
    let t_end = beats.iter().map(|b| b.r_peak_ts_ms).max().unwrap_or(0);
    let mut row = RecordSummaryRow {
        t0_ms: t0,
        t_end_ms: t_end,
        duration_h: (t_end - t0) as f64 / 3_600_000.0,
        n_beats: n as i64,
        n_nn: n_nn as i64,
        nn_pct: 100.0 * n_nn as f64 / n as f64,
        mean_hr: mean(&hr),
        min_hr: hr.iter().copied().fold(f64::INFINITY, f64::min),
        max_hr: hr.iter().copied().fold(f64::NEG_INFINITY, f64::max),
        mean_sqi: mean(&q),
        usable_hours: hrv.iter().filter(|r| r.usable).count() as f64 * 5.0 / 60.0,
        n_hrv_windows: hrv.len() as i64,
        ..Default::default()
    };
    if n_nn >= MIN_NN_HRV {
        let td = time_domain(&nn);
        let pc = poincare(&nn);
        row.sdnn_record = td.sdnn;
        row.rmssd_record = td.rmssd;
        row.pnn50_record = td.pnn50;
        row.hti_record = hrv_triangular_index(&nn);
        row.sd1_record = pc.sd1;
        row.sd2_record = pc.sd2;
        // SDANN / SDNN index：300 s 段，段内 ≥30 个 NN 拍
        let mut means: Vec<f64> = Vec::new();
        let mut sds: Vec<f64> = Vec::new();
        // 同样是「每段全表扫」→ 一趟分组（BTreeMap 键升序，段内保持原顺序）
        let mut seg_groups: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
        for (i, b) in beats.iter().enumerate() {
            let s = (b.r_peak_ts_ms - t0).div_euclid(300_000);
            if b.is_nn {
                seg_groups.entry(s).or_default().push(rr[i]);
            }
        }
        for (_s, v) in seg_groups {
            if v.len() >= 30 {
                means.push(mean(&v));
                sds.push(std_ddof1(&v));
            }
        }
        if means.len() >= 2 {
            row.sdann = Some(std_ddof1(&means));
            row.sdnn_index = Some(mean(&sds));
            row.n_5min_segments = Some(means.len() as i64);
        }
        if let Some(bp) = band_powers(&nn) {
            row.tp_ms2 = Some(bp.tp);
            row.vlf_ms2 = Some(bp.vlf);
            row.lf_ms2 = Some(bp.lf);
            row.hf_ms2 = Some(bp.hf);
            row.lf_nu = bp.lf_nu;
            row.hf_nu = bp.hf_nu;
            row.lf_hf = bp.lf_hf;
        }
    }
    // 不规则负荷（AF 筛查代理）：按 Python 口径在整条记录的 RR+时间戳上算
    let t_sec: Vec<f64> = beats
        .iter()
        .map(|b| (b.r_peak_ts_ms - t0) as f64 / 1000.0)
        .collect();
    let ev = event_metrics(&rr, &t_sec);
    row.irregular_burden_pct = ev.irregular_burden_pct;
    row.irregular_window_count = Some(ev.irregular_window_count);
    row.irregular_window_total = Some(ev.irregular_window_total);
    if beats.iter().any(|b| b.artifact_evaluated) {
        let ect_codes: Vec<u8> = beats
            .iter()
            .map(|b| b.ectopic_class.map(|c| c.as_u8()).unwrap_or(0))
            .collect();
        let pvc_cnt = beats
            .iter()
            .filter(|b| b.ectopic_class == Some(crate::types::EctopicClass::PvcLike))
            .count() as i64;
        let pac_cnt = beats
            .iter()
            .filter(|b| b.ectopic_class == Some(crate::types::EctopicClass::PacLike))
            .count() as i64;
        let rel_cnt = beats
            .iter()
            .filter(|b| b.ectopic_class.is_some() && b.ectopic_reliable == Some(true))
            .count() as i64;
        let ar = crate::daily_support::arrhythmia_patterns(&rr, &ect_codes);
        row.pvc_like_count = pvc_cnt;
        row.pac_like_count = pac_cnt;
        row.ectopic_count = pvc_cnt + pac_cnt;
        row.ectopic_reliable_count = rel_cnt;
        row.couplets = ar.couplets;
        row.triplets = ar.triplets;
        row.nsvt = ar.nsvt.unwrap_or(0);
        row.bigeminy_runs = ar.bigeminy_runs;
        row.pvc_burden_pct = ar.pvc_burden_pct;
        row.pac_burden_pct = ar.pac_burden_pct;
        let tot_h = rr.iter().sum::<f64>() / 3_600_000.0;
        row.ectopic_per_hour = (tot_h > 0.0).then_some(row.ectopic_count as f64 / tot_h);
    }
    vec![row]
}

/// 由逐拍序列算出四张表。
///
/// 只保留 `rr_ms` 有限的拍（等价于 Python `events` 表没有末拍的口径）；
/// `Beats` 为空时返回空表（`record_summary` 无行——没有 R 峰就没有记录区间）。
pub fn compute(beats: &Beats) -> MetricsTables {
    let finite: Vec<&Beat> = beats
        .beats
        .iter()
        .filter(|b| b.rr_ms.is_finite())
        .collect();
    if finite.is_empty() {
        return MetricsTables::default();
    }
    let hr_1min = build_hr_1min(&finite);
    let hrv_5min = build_hrv_5min(&finite);
    let hourly = build_hourly(&finite);
    let record_summary = build_record_summary(&finite, &hrv_5min);
    MetricsTables {
        hr_1min,
        hrv_5min,
        hourly,
        record_summary,
    }
}

// ---------------------------------------------------------------------------
// 单测（公式级；整表对账在 tests/ 里）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(a: f64, b: f64, tol: f64) {
        assert!((a - b).abs() <= tol * b.abs().max(1.0), "a={a} b={b}");
    }

    #[test]
    fn time_domain_matches_hand_calc() {
        let nn = [800.0, 810.0, 790.0, 850.0];
        let td = time_domain(&nn);
        approx(td.mean_rr.unwrap(), 812.5, 1e-12);
        let m = 812.5;
        let ss: f64 = nn.iter().map(|v| (v - m) * (v - m)).sum();
        approx(td.sdnn.unwrap(), (ss / 3.0).sqrt(), 1e-12);
        approx(td.rmssd.unwrap(), (4100.0f64 / 3.0).sqrt(), 1e-12);
        assert_eq!(td.pnn50.unwrap(), 100.0 / 3.0);
    }

    #[test]
    fn percentile_matches_numpy_linear() {
        // 期望值来自 .venv numpy 2.5.4：np.percentile 默认 method="linear"
        let x = [1.0, 2.0, 3.0, 4.0];
        approx(percentile(&x, 5.0), 1.15, 1e-12);
        approx(percentile(&x, 50.0), 2.5, 1e-12);
        approx(percentile(&x, 95.0), 3.85, 1e-12);
        // 长度 10 的等差序列
        let y: Vec<f64> = (0..10).map(|i| 60.0 + i as f64 * 5.0).collect();
        // np.percentile(y,5)=62.25, np.percentile(y,95)=102.75
        approx(percentile(&y, 5.0), 62.25, 1e-12);
        approx(percentile(&y, 95.0), 102.75, 1e-12);
        // 单元素 / 空
        assert_eq!(percentile(&[7.0], 5.0), 7.0);
        assert!(percentile(&[], 5.0).is_nan());
        // 不要求输入已排序
        approx(percentile(&[4.0, 1.0, 3.0, 2.0], 50.0), 2.5, 1e-12);
    }

    #[test]
    fn rolling_median_edge_padded() {
        // 窗口 3：边界用边缘值填充
        let x = [1.0, 10.0, 2.0, 8.0];
        let m = rolling_median(&x, 3);
        assert_eq!(m[0], 1.0); // [1,1,10] -> 1
        assert_eq!(m[1], 2.0); // [1,10,2] -> 2
        assert_eq!(m[2], 8.0); // [10,2,8] -> 8
        assert_eq!(m[3], 8.0); // [2,8,8] -> 8
    }

    #[test]
    fn histogram_right_open() {
        let bins = [0.0, 1.0, 2.0, 3.0];
        let h = histogram(&[0.0, 1.0, 2.0, 2.9], &bins);
        assert_eq!(h, vec![1.0, 1.0, 2.0]);
    }

    #[test]
    fn poincare_identity() {
        // 交替 800/1000：SD1 应远大于 SD2
        let nn: Vec<f64> = (0..200)
            .map(|i| if i % 2 == 0 { 800.0 } else { 1000.0 })
            .collect();
        let pc = poincare(&nn);
        let sd1 = pc.sd1.unwrap();
        let sd2 = pc.sd2.unwrap();
        assert!(sd1 > 100.0);
        assert!(sd2 < 20.0);
    }

    #[test]
    fn dfa_white_noise_near_half() {
        // 确定性伪随机序列（LCG），DFA α1 应在 0.5 附近
        let mut s: u64 = 12345;
        let nn: Vec<f64> = (0..4000)
            .map(|_| {
                s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                let u = ((s >> 11) as f64) / ((1u64 << 53) as f64);
                800.0 + 100.0 * (u - 0.5)
            })
            .collect();
        let (a1, a2) = dfa(&nn);
        let a1 = a1.expect("a1");
        let a2 = a2.expect("a2");
        assert!(a1 > 0.3 && a1 < 0.8, "a1={a1}");
        assert!(a2 > 0.3 && a2 < 0.9, "a2={a2}");
    }

    #[test]
    fn prsa_detects_deceleration() {
        // 一段稳定 RR 后跟一个短-长序列：减速锚点应使 DC > 0
        let mut rr = vec![800.0f64; 40];
        rr[20] = 700.0;
        rr[21] = 900.0;
        let valid = vec![true; rr.len()];
        let (c, n) = prsa(&rr, &valid, true);
        let c = c.expect("curve");
        assert!(n >= 1);
        assert!(dc_from_curve(&c) > 0.0);
    }

    #[test]
    fn empty_beats_gives_empty_tables() {
        let t = compute(&Beats::default());
        assert!(t.hr_1min.is_empty());
        assert!(t.hrv_5min.is_empty());
        assert!(t.hourly.is_empty());
        assert!(t.record_summary.is_empty());
    }

    #[test]
    fn nan_last_beat_is_ignored() {
        let mut beats = Vec::new();
        for i in 0..10 {
            beats.push(Beat {
                peak_index: i * 100,
                peak_frac: 0.0,
                r_peak_ts_ms: 1_792_000_000_000 + i as i64 * 800,
                rr_ms: 800.0,
                is_nn: true,
                quality: 1.0,
                rr_ratio_local: 1.0,
                rr_local_median_ms: 800.0,
                artifact_suspect: false,
                missed_beat_suspect: false,
                ..Default::default()
            });
        }
        beats.last_mut().unwrap().rr_ms = f32::NAN;
        let t = compute(&Beats { beats });
        assert_eq!(t.record_summary[0].n_beats, 9);
        assert_eq!(t.hr_1min.iter().map(|r| r.n_beats).sum::<i64>(), 9);
    }
}
