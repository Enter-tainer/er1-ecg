//! R 峰检测（`EVENTS_VERSION = rus2.0`，TECH-113）。
//!
//! # 架构与设计依据
//!
//! 实测（22 条真机 ER1 记录 / 366 h，见 TECH-113 评测）表明旧版 `rus1.0` 在运动段大量
//! 漏检与 197.4 bpm 硬封顶来自三处瓶颈：`300 ms` 硬下限（197.4 bpm）、窗口级
//! `p99/median >= 4.5` 在 180+ bpm 整段拒检、`last_emit` 停滞拖长滑窗。
//!
//! `rus2.0` 采用同台评测最优的纯 Rust 零依赖两阶段管线（零域偏移，24 h 记录 < 0.6 s）：
//! * **阶段 1（带通 + Hamilton 8 拍中位 + 动态保护，离线与流式共用核心）**：
//!   1. 8–20 Hz Butterworth 3 阶零相位带通（抑制运动基线漂移与 T 波）。
//!   2. L1 微分 `|Δx|` + 80 ms 居中平滑包络（抗 10+ mV 运动大尖峰，不平方防阈爆），
//!      配 2.5 s 裁剪均值背景基底防止 T 波污染噪声估计。
//!   3. 6 s 窗 `p97/p20 >= 3.80` 门控纯粹高斯噪声（舒张期占绝大多数，即使 190+ bpm
//!      依然有干净基底；纯噪声下 `noise_pure` 降至 0 误触发）。
//!   4. `O(n)` 簇切分局部极大筛选（硬下限 `240 ms` = 250 bpm 上限）+ 8 拍中位
//!      SPKI/NPKI + 1.5× Search-back + 动态早搏/T 波守卫 + 导联主极性锁定与抛物线亚采样精定位。
//! * **阶段 2（离线整段 [`detect_rpeaks`] 专属）**：
//!   1. 从清洁 NN 拍构建 21 点（±80 ms）零均值 L2 归一化中位 QRS 模板。
//!   2. 短 RR（`< 300 ms` 或 `< 0.60 × med31 且 < 360 ms`）模板一致性伪迹剪枝，
//!      保留高相关真实高频心跳、剔除运动双峰。
//!   3. 长缺口（`rr > 1.65 × med31`）NCC 模板回捞（动态间距 `(0.55×med31).clamp(240, 420) ms`）。
//!
//! # 公开契约
//!
//! * [`detect_rpeaks`]：离线整段入口（WASM / CLI / iOS 入库共用）。
//! * [`StreamDetector`] / [`detect_rpeaks_chunked`] / [`detect_rpeaks_with_rr`]：
//!   低延迟流式阶段-1 检测器（iOS 实时 BLE FFI 使用），保留 ~280 ms 确定延迟、
//!   NaN/Inf 与 `mark_gap` 清空语义。

use crate::rr::{rolling_median, MEDIAN_TOL, MEDIAN_WIN, NN_MAX_MS, NN_MIN_MS};
use crate::types::{Peaks, PAD_ADC};

// ---------------------------------------------------------------------------
// 算法常量
// ---------------------------------------------------------------------------

/// 默认采样率（Hz）。
pub const DEFAULT_FS: f64 = 125.0;

const BAND_LO: f64 = 8.0;
const BAND_HI: f64 = 20.0;
const ORDER: usize = 3;
const NSEC_MAX: usize = 6;
const EDGE_MAX: usize = 32;

const INTEGRATION_MS: f64 = 80.0;
const BG_BASE_MS: f64 = 2500.0;
const MIN_RR_MS: f64 = 240.0;
const MAX_RR_MS: f64 = 2000.0;
const TWAVE_MS: f64 = 360.0;
const REFINE_S1_MS: f64 = 80.0;
const REFINE_S2_MS: f64 = 48.0;
const TPL_HALF_MS: f64 = 80.0;

/// 6 s 窗 `p97 / p20` 噪声门控阈值（实测 `noise_pure max=3.64`，运动 185+ bpm `min>=3.94`）。
const NOISE_P97_P20_THR: f64 = 3.80;
const NOISE_WIN_S: f64 = 6.0;
const NOISE_STRIDE_S: f64 = 2.0;

/// Stage-2 参数。
const TPL_MIN_NN: usize = 10;
const TPL_MAX_SAMPLES: usize = 200;
const STAGE2_MIN_PEAKS: usize = 12;
const GAP_RATIO_TRIGGER: f64 = 1.65;
const GAP_MAX_MS: f64 = 120_000.0;
const GAP_NCC_THR: f64 = 0.72;

/// 流式缓冲参数。
const BUF_CAP: usize = 1024;
const BUFFER_MS: f64 = 6000.0;
/// 至少超过 `min_dist (240 ms)` 与 `edge (21 样本 = 168 ms)`，确保块大小稳定性。
const POST_CTX_MS: f64 = 280.0;
const MIN_WINDOW_MS: f64 = 400.0;
const STREAM_COMPACT_AT: usize = 8192;

// ---------------------------------------------------------------------------
// 复数（零依赖，仅滤波器设计用）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
struct Cplx {
    re: f64,
    im: f64,
}

impl Cplx {
    #[inline]
    fn new(re: f64, im: f64) -> Self {
        Self { re, im }
    }
    #[inline]
    fn add(self, o: Cplx) -> Cplx {
        Cplx::new(self.re + o.re, self.im + o.im)
    }
    #[inline]
    fn mul(self, o: Cplx) -> Cplx {
        Cplx::new(
            self.re * o.re - self.im * o.im,
            self.re * o.im + self.im * o.re,
        )
    }
    #[inline]
    fn div(self, o: Cplx) -> Cplx {
        let den = o.re * o.re + o.im * o.im;
        Cplx::new(
            (self.re * o.re + self.im * o.im) / den,
            (self.im * o.re - self.re * o.im) / den,
        )
    }
    fn sqrt(self) -> Cplx {
        if self.im == 0.0 {
            if self.re >= 0.0 {
                return Cplx::new(self.re.sqrt(), 0.0);
            }
            return Cplx::new(0.0, (-self.re).sqrt());
        }
        let mag = self.re.hypot(self.im);
        let re = (0.5 * (mag + self.re)).sqrt();
        let mut im = (0.5 * (mag - self.re)).sqrt();
        if self.im < 0.0 {
            im = -im;
        }
        Cplx::new(re, im)
    }
}

#[inline]
fn round_ties_even_usize(x: f64, min_val: usize) -> usize {
    (x.round_ties_even() as i64).max(min_val as i64) as usize
}

// ---------------------------------------------------------------------------
// 滤波器设计与参数
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct Params {
    fs: f64,
    n_sections: usize,
    sos: [[f64; 6]; NSEC_MAX],
    zi: [[f64; 2]; NSEC_MAX],
    edge: usize,
    fp_min_len: usize,
    integ_w: usize,
    bg_w: usize,
    min_dist: usize,
    twave_samples: usize,
    half_refine_s1: usize,
    half_refine_s2: usize,
    tpl_half_w: usize,
    slope_half_w: usize,
    noise_win: usize,
    noise_stride: usize,
    init_block: usize,
    post_ctx: usize,
    buffer_samples: usize,
    min_window: usize,
}

impl Params {
    /// 设计 3 阶 Butterworth 8–20 Hz 二阶节（与 `scipy.signal.butter(..., output='sos')` 等价）。
    fn design(fs_in: f64) -> Self {
        let fs = if fs_in > 0.0 && fs_in.is_finite() {
            fs_in
        } else {
            DEFAULT_FS
        };
        let f_s = 2.0_f64;
        let nyq = (fs * 0.5).max(1.0);
        let wn0 = (BAND_LO / nyq).clamp(1e-4, 0.998);
        let wn1 = (BAND_HI / nyq).clamp(wn0 + 1e-4, 0.999);
        let w0 = 2.0 * f_s * (std::f64::consts::PI * wn0 / f_s).tan();
        let w1 = 2.0 * f_s * (std::f64::consts::PI * wn1 / f_s).tan();
        let bw = w1 - w0;
        let wo = (w0 * w1).sqrt();

        let n = ORDER.clamp(1, NSEC_MAX);
        let mut p = [Cplx::default(); 2 * NSEC_MAX];
        let mut np = 0usize;
        for k in 0..n {
            let m = (-(n as i32) + 1 + 2 * k as i32) as f64;
            let th = std::f64::consts::PI * m / (2.0 * n as f64);
            let pl = Cplx::new(-th.cos(), -th.sin());
            let q = Cplx::new(pl.re * bw * 0.5, pl.im * bw * 0.5);
            let q2 = q.mul(q);
            let sd = Cplx::new(q2.re - wo * wo, q2.im).sqrt();
            p[np] = q.add(sd);
            np += 1;
            p[np] = q.add(Cplx::new(-sd.re, -sd.im));
            np += 1;
        }

        let fs2 = 4.0_f64;
        let mut prod = Cplx::new(1.0, 0.0);
        for pi in p.iter_mut().take(np) {
            let fm = Cplx::new(fs2 - pi.re, -pi.im);
            prod = prod.mul(fm);
            *pi = Cplx::new(fs2 + pi.re, pi.im).div(fm);
        }
        let gain_bw = bw.powf(n as f64);
        let gain_4 = 4.0_f64.powf(n as f64);
        let mag2 = prod.re * prod.re + prod.im * prod.im;
        let gain = if mag2 > 0.0 {
            gain_bw * gain_4 * prod.re / mag2
        } else {
            gain_bw * gain_4
        };

        let mut pairs = [Cplx::default(); NSEC_MAX];
        let mut n_pairs = 0usize;
        for &pi in p.iter().take(np) {
            if pi.im > 1e-12 && n_pairs < NSEC_MAX {
                pairs[n_pairs] = pi;
                n_pairs += 1;
            }
        }
        for i in 1..n_pairs {
            let key = pairs[i];
            let ka = key.im.atan2(key.re);
            let mut j = i;
            while j > 0 && pairs[j - 1].im.atan2(pairs[j - 1].re) > ka {
                pairs[j] = pairs[j - 1];
                j -= 1;
            }
            pairs[j] = key;
        }

        let mut sos = [[0.0_f64; 6]; NSEC_MAX];
        for (i, &pair) in pairs.iter().enumerate().take(n_pairs) {
            let (b0, b1, b2) = if n_pairs == 1 {
                (1.0, 0.0, -1.0)
            } else if i == 0 {
                (1.0, -2.0, 1.0)
            } else if i == n_pairs - 1 {
                (1.0, 2.0, 1.0)
            } else {
                (1.0, 0.0, -1.0)
            };
            sos[i][0] = b0;
            sos[i][1] = b1;
            sos[i][2] = b2;
            sos[i][3] = 1.0;
            sos[i][4] = -2.0 * pair.re;
            sos[i][5] = pair.re * pair.re + pair.im * pair.im;
        }
        let n_sections = n_pairs.max(1);
        if n_pairs == 0 {
            sos[0] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        } else {
            sos[0][0] *= gain;
            sos[0][1] *= gain;
            sos[0][2] *= gain;
        }

        let mut zi = [[0.0_f64; 2]; NSEC_MAX];
        let mut scale = 1.0_f64;
        for si in 0..n_sections {
            let b = &sos[si];
            let sb = b[0] + b[1] + b[2];
            let sa = 1.0 + b[4] + b[5];
            let y_inf = if sa != 0.0 { sb / sa } else { 0.0 };
            let d1 = b[1] - y_inf * b[4];
            let d2 = b[2] - y_inf * b[5];
            zi[si][0] = scale * (d1 + d2);
            zi[si][1] = scale * d2;
            scale *= y_inf;
        }

        let ntaps = 2 * n_sections + 1;
        let edge = (ntaps * 3).min(EDGE_MAX);
        let fp_min_len = 3 * ntaps;

        let post_ctx = round_ties_even_usize(POST_CTX_MS * fs / 1000.0, 1);
        let min_dist = round_ties_even_usize(MIN_RR_MS * fs / 1000.0, 1);
        let buffer_samples =
            round_ties_even_usize(BUFFER_MS * fs / 1000.0, post_ctx + min_dist + 16).min(BUF_CAP);

        Self {
            fs,
            n_sections,
            sos,
            zi,
            edge,
            fp_min_len,
            integ_w: round_ties_even_usize(INTEGRATION_MS * fs / 1000.0, 1),
            bg_w: round_ties_even_usize(BG_BASE_MS * fs / 1000.0, 1),
            min_dist,
            twave_samples: round_ties_even_usize(TWAVE_MS * fs / 1000.0, 1),
            half_refine_s1: round_ties_even_usize(REFINE_S1_MS * fs / 1000.0, 1),
            half_refine_s2: round_ties_even_usize(REFINE_S2_MS * fs / 1000.0, 1),
            tpl_half_w: round_ties_even_usize(TPL_HALF_MS * fs / 1000.0, 4),
            slope_half_w: round_ties_even_usize(0.048 * fs, 2),
            noise_win: round_ties_even_usize(NOISE_WIN_S * fs, 16),
            noise_stride: round_ties_even_usize(NOISE_STRIDE_S * fs, 8),
            init_block: round_ties_even_usize(2.0 * fs, 16),
            post_ctx,
            buffer_samples,
            min_window: round_ties_even_usize(MIN_WINDOW_MS * fs / 1000.0, 16),
        }
    }
}

// ---------------------------------------------------------------------------
// 通用 DSP 与次序统计原语
// ---------------------------------------------------------------------------

#[inline]
fn cmp_f64(a: &f64, b: &f64) -> std::cmp::Ordering {
    a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal)
}

fn sosfilt_inplace(p: &Params, x: &mut [f64], zi: &mut [[f64; 2]; NSEC_MAX]) {
    for v in x.iter_mut() {
        let mut vv = *v;
        for s in 0..p.n_sections {
            let b = &p.sos[s];
            let z0 = zi[s][0];
            let z1 = zi[s][1];
            let y = b[0] * vv + z0;
            zi[s][0] = b[1] * vv - b[4] * y + z1;
            zi[s][1] = b[2] * vv - b[5] * y;
            vv = y;
        }
        *v = vv;
    }
}

fn bandpass_filtfilt_into(p: &Params, x: &[f64], out: &mut Vec<f64>, ext: &mut Vec<f64>) {
    let n = x.len();
    out.resize(n, 0.0);
    if n == 0 {
        return;
    }
    let edge = p.edge;
    if n < p.fp_min_len || n <= edge {
        out.copy_from_slice(x);
        return;
    }
    let ext_len = n + 2 * edge;
    ext.resize(ext_len, 0.0);
    for i in 0..edge {
        ext[i] = 2.0 * x[0] - x[edge - i];
    }
    ext[edge..edge + n].copy_from_slice(x);
    for i in 0..edge {
        ext[edge + n + i] = 2.0 * x[n - 1] - x[n - 2 - i];
    }

    let mut zi = [[0.0_f64; 2]; NSEC_MAX];
    for s in 0..p.n_sections {
        zi[s][0] = p.zi[s][0] * ext[0];
        zi[s][1] = p.zi[s][1] * ext[0];
    }
    sosfilt_inplace(p, &mut ext[..ext_len], &mut zi);

    ext[..ext_len].reverse();
    for s in 0..p.n_sections {
        zi[s][0] = p.zi[s][0] * ext[0];
        zi[s][1] = p.zi[s][1] * ext[0];
    }
    sosfilt_inplace(p, &mut ext[..ext_len], &mut zi);
    ext[..ext_len].reverse();

    out.copy_from_slice(&ext[edge..edge + n]);
}

/// 居中滑动平均（O(n) 前缀和；边界自动缩短分母，与原型实现一致）。
fn moving_avg_centered_into(x: &[f64], w: usize, out: &mut Vec<f64>, pre: &mut Vec<f64>) {
    let n = x.len();
    out.resize(n, 0.0);
    if n == 0 || w <= 1 {
        out.copy_from_slice(x);
        return;
    }
    let half = (w - 1) / 2;
    pre.clear();
    pre.reserve(n + 1);
    pre.push(0.0);
    let mut acc = 0.0_f64;
    for &v in x {
        acc += v;
        pre.push(acc);
    }
    for i in 0..n {
        let lo = i.saturating_sub(half);
        let hi = (i + half + 1).min(n);
        out[i] = (pre[hi] - pre[lo]) / (hi - lo) as f64;
    }
}

/// 因果尾随滑动平均（仅依赖 `[i+1-w ..= i]`，流式块边界无关）。
fn moving_avg_causal_into(x: &[f64], w: usize, out: &mut Vec<f64>, pre: &mut Vec<f64>) {
    let n = x.len();
    out.resize(n, 0.0);
    if n == 0 || w <= 1 {
        out.copy_from_slice(x);
        return;
    }
    pre.clear();
    pre.reserve(n + 1);
    pre.push(0.0);
    let mut acc = 0.0_f64;
    for &v in x {
        acc += v;
        pre.push(acc);
    }
    for i in 0..n {
        let hi = i + 1;
        let lo = hi.saturating_sub(w);
        out[i] = (pre[hi] - pre[lo]) / (hi - lo) as f64;
    }
}

#[inline]
fn median_slice_mut(buf: &mut [f64]) -> f64 {
    let n = buf.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return buf[0];
    }
    let hi = n / 2;
    buf.select_nth_unstable_by(hi, cmp_f64);
    let v_hi = buf[hi];
    if n % 2 == 1 {
        v_hi
    } else {
        buf[..hi].select_nth_unstable_by(hi - 1, cmp_f64);
        0.5 * (buf[hi - 1] + v_hi)
    }
}

fn median_vec(xs: &[f64], scratch: &mut Vec<f64>) -> f64 {
    scratch.clear();
    scratch.extend_from_slice(xs);
    median_slice_mut(scratch)
}

/// 用 introselect 计算 `slice` 的 `(q_hi / q_lo)` 分位比，复用 `scratch` 不触发额外堆分配。
fn pctl_ratio(slice: &[f64], q_hi: f64, q_lo: f64, scratch: &mut Vec<f64>) -> f64 {
    let n = slice.len();
    if n < 8 {
        return 0.0;
    }
    scratch.clear();
    scratch.extend_from_slice(slice);

    let pctl = |q: f64, b: &mut [f64]| -> f64 {
        let idx = q / 100.0 * (n - 1) as f64;
        let lo = (idx.floor() as usize).min(n - 1);
        let hi = (lo + 1).min(n - 1);
        let frac = idx - lo as f64;
        b.select_nth_unstable_by(lo, cmp_f64);
        let vlo = b[lo];
        if lo == hi {
            vlo
        } else {
            b[lo + 1..].select_nth_unstable_by(0, cmp_f64);
            let vhi = b[lo + 1];
            vlo + (vhi - vlo) * frac
        }
    };

    let plo = pctl(q_lo, scratch);
    let phi = pctl(q_hi, scratch);
    if plo <= 1e-12 {
        if phi > 1e-12 {
            100.0
        } else {
            0.0
        }
    } else {
        phi / plo
    }
}

/// 导联正负极 98 分位估计（`p_hi, n_hi`），用于锁定 R 峰主极性，防止双相带通在 R/S 间跳变。
fn polarity_98_levels(bp: &[f64], pos: &mut Vec<f64>, neg: &mut Vec<f64>) -> (f64, f64) {
    if bp.is_empty() {
        return (0.0, 0.0);
    }
    let step = (bp.len() / 4096).max(1);
    pos.clear();
    neg.clear();
    for &v in bp.iter().step_by(step) {
        if v >= 0.0 {
            pos.push(v);
        } else {
            neg.push(-v);
        }
    }
    let p98 = |v: &mut Vec<f64>| -> f64 {
        let m = v.len();
        if m == 0 {
            return 0.0;
        }
        let k = ((m - 1) as f64 * 0.98).round() as usize;
        v.select_nth_unstable_by(k, cmp_f64);
        v[k]
    };
    (p98(pos), p98(neg))
}

#[inline]
fn pol_sign(pos_lvl: f64, neg_lvl: f64) -> f64 {
    if pos_lvl >= 0.85 * neg_lvl {
        1.0
    } else {
        -1.0
    }
}

#[inline]
fn parabolic_offset(y0: f64, y1: f64, y2: f64) -> f64 {
    let den = y0 - 2.0 * y1 + y2;
    if den.abs() < 1e-12 {
        return 0.0;
    }
    let off = 0.5 * (y0 - y2) / den;
    if !off.is_finite() {
        return 0.0;
    }
    off.clamp(-0.5, 0.5)
}

fn refine_peak_pol(bp: &[f64], lo: usize, hi: usize, pol: f64) -> (u32, f32) {
    let lo = lo.min(bp.len().saturating_sub(1));
    let hi = hi.min(bp.len()).max(lo + 1);
    let mut best = lo;
    let mut best_v = bp[lo] * pol;
    for (j, &v) in bp.iter().enumerate().take(hi).skip(lo + 1) {
        let s = v * pol;
        if s > best_v {
            best_v = s;
            best = j;
        }
    }
    let mut off = 0.0;
    if best > 0 && best + 1 < bp.len() {
        off = parabolic_offset(bp[best - 1], bp[best], bp[best + 1]);
    }
    (best as u32, off as f32)
}

fn local_maxima_1d(x: &[f64], out: &mut Vec<usize>) {
    out.clear();
    let n = x.len();
    if n < 3 {
        return;
    }
    let mut i = 1usize;
    let i_max = n - 1;
    while i < i_max {
        if x[i - 1] < x[i] {
            let mut i_ahead = i + 1;
            while i_ahead < i_max && x[i_ahead] == x[i] {
                i_ahead += 1;
            }
            if x[i_ahead] < x[i] {
                out.push((i + i_ahead - 1) / 2);
                i = i_ahead;
            }
        }
        i += 1;
    }
}

/// 严格等价 `select_by_peak_distance`，先按 `mindist` 切分独立连通簇，复用 scratch，避免全局大排序。
fn select_by_peak_distance_clustered(
    peaks: &[usize],
    x: &[f64],
    mindist: usize,
    out: &mut Vec<usize>,
    order: &mut Vec<usize>,
    keep: &mut Vec<bool>,
) {
    out.clear();
    let n = peaks.len();
    if n == 0 {
        return;
    }
    let mut start = 0usize;
    for k in 1..=n {
        if k == n || peaks[k] - peaks[k - 1] >= mindist {
            let sub = &peaks[start..k];
            let m = sub.len();
            if m == 1 {
                out.push(sub[0]);
            } else {
                order.clear();
                order.extend(0..m);
                order.sort_by(|&a, &b| cmp_f64(&x[sub[b]], &x[sub[a]]));
                keep.clear();
                keep.resize(m, true);
                for &idx in order.iter() {
                    if !keep[idx] {
                        continue;
                    }
                    let mut j = idx;
                    while j > 0 {
                        j -= 1;
                        if sub[idx] - sub[j] < mindist {
                            keep[j] = false;
                        } else {
                            break;
                        }
                    }
                    let mut j = idx + 1;
                    while j < m && sub[j] - sub[idx] < mindist {
                        keep[j] = false;
                        j += 1;
                    }
                }
                for (i, &p) in sub.iter().enumerate() {
                    if keep[i] {
                        out.push(p);
                    }
                }
            }
            start = k;
        }
    }
}

// ---------------------------------------------------------------------------
// Hamilton 8 拍环形中位状态与通用判决逻辑（阶段 1 离线/流式共用）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Ring8 {
    buf: [f64; 8],
    len: usize,
    pos: usize,
}

impl Ring8 {
    fn new(init: f64) -> Self {
        Self {
            buf: [init; 8],
            len: 0,
            pos: 0,
        }
    }
    fn reset(&mut self, init: f64) {
        self.buf = [init; 8];
        self.len = 0;
        self.pos = 0;
    }
    fn push(&mut self, v: f64) {
        if self.len < 8 {
            self.buf[self.len] = v;
            self.len += 1;
        } else {
            self.buf[self.pos] = v;
            self.pos = (self.pos + 1) % 8;
        }
    }
    fn median(&self) -> f64 {
        if self.len == 0 {
            return 0.0;
        }
        let mut tmp = self.buf;
        median_slice_mut(&mut tmp[..self.len])
    }
}

#[inline]
fn is_double_or_twave(
    dt: usize,
    h: f64,
    slope: f64,
    rr_med: f64,
    has_rr: bool,
    q_med: f64,
    prev_slope: f64,
    twave_samples: usize,
) -> bool {
    if dt >= twave_samples {
        return false;
    }
    if slope < 0.45 * prev_slope {
        return true;
    }
    if has_rr && (dt as f64) < 0.55 * rr_med {
        return slope < 0.60 * prev_slope || h < 0.55 * q_med || h > 3.5 * q_med;
    }
    has_rr && (dt as f64) < 0.65 * rr_med && (slope < 0.60 * prev_slope || h < 0.55 * q_med)
}

#[derive(Clone, Copy, Debug)]
struct HamiltonState {
    thr: f64,
    rr_med: f64,
    has_rr: bool,
    q_med: f64,
}

#[inline]
fn hamilton_thresholds(
    p: &Params,
    qrs_buf: &Ring8,
    noise_buf: &Ring8,
    rr_buf: &Ring8,
    bg_val: f64,
) -> HamiltonState {
    let q_med = qrs_buf.median();
    let n_med = noise_buf.median();
    let mut thr = n_med + 0.25 * (q_med - n_med).max(0.0);
    let bg_floor = 2.0 * bg_val;
    if thr < bg_floor {
        thr = bg_floor;
    }
    let rr_med = if rr_buf.len == 0 {
        0.800 * p.fs
    } else {
        rr_buf.median()
    };
    HamiltonState {
        thr,
        rr_med,
        has_rr: rr_buf.len >= 3,
        q_med,
    }
}

#[inline]
fn push_rr_if_plausible(p: &Params, rr_buf: &mut Ring8, rr_s: f64) {
    if rr_s >= 0.24 * p.fs && rr_s <= 2.0 * p.fs {
        rr_buf.push(rr_s);
    }
}

#[inline]
fn max_absdiff_around(absdiff: &[f64], c: usize, half: usize) -> f64 {
    let lo = c.saturating_sub(half);
    let hi = (c + half + 1).min(absdiff.len());
    let mut mx = 0.0_f64;
    for &v in &absdiff[lo..hi] {
        if v > mx {
            mx = v;
        }
    }
    mx
}

// ---------------------------------------------------------------------------
// 阶段 2（离线）：QRS 模板构建、NCC 计算、短 RR 伪迹剪枝与缺口回捞
// ---------------------------------------------------------------------------

fn build_qrs_template(
    bp: &[f64],
    peaks: &Peaks,
    med31: &[f64],
    fs_f: f64,
    half_w: usize,
) -> Option<(Vec<f64>, f64)> {
    let win_len = 2 * half_w + 1;
    let step_ms = 1000.0 / fs_f;
    let n = peaks.len();
    let mut nn_idx: Vec<usize> = Vec::with_capacity(n);
    for i in 0..n.saturating_sub(1) {
        let rr = (peaks.pos(i + 1) - peaks.pos(i)) * step_ms;
        let m = med31[i];
        let is_nn = rr >= NN_MIN_MS && rr <= NN_MAX_MS && (rr - m).abs() <= MEDIAN_TOL * m;
        if is_nn {
            let idx = peaks.index[i] as usize;
            if idx >= half_w && idx + half_w < bp.len() {
                nn_idx.push(idx);
            }
        }
    }
    if nn_idx.len() < TPL_MIN_NN {
        return None;
    }

    let step = (nn_idx.len() / TPL_MAX_SAMPLES).max(1);
    let mut chosen = Vec::with_capacity(TPL_MAX_SAMPLES);
    for idx in nn_idx.into_iter().step_by(step).take(TPL_MAX_SAMPLES) {
        chosen.push(idx);
    }

    let mut tpl = vec![0.0_f64; win_len];
    let mut col = Vec::with_capacity(chosen.len());
    for k in 0..win_len {
        col.clear();
        for &c in &chosen {
            col.push(bp[c - half_w + k]);
        }
        tpl[k] = median_slice_mut(&mut col);
    }
    let mean = tpl.iter().sum::<f64>() / win_len as f64;
    for v in &mut tpl {
        *v -= mean;
    }
    let norm = tpl.iter().map(|v| v * v).sum::<f64>().sqrt();
    if norm <= 1e-12 {
        return None;
    }
    Some((tpl, norm))
}

#[inline]
fn ncc_at(bp: &[f64], center: usize, tpl: &[f64], tpl_norm: f64, half_w: usize) -> (f64, f64) {
    let win_len = 2 * half_w + 1;
    if center < half_w || center + half_w >= bp.len() {
        return (0.0, 0.0);
    }
    let seg = &bp[center - half_w..=center + half_w];
    let mean = seg.iter().sum::<f64>() / win_len as f64;
    let mut dot = 0.0_f64;
    let mut norm2 = 0.0_f64;
    for k in 0..win_len {
        let s = seg[k] - mean;
        dot += s * tpl[k];
        norm2 += s * s;
    }
    let seg_norm = norm2.sqrt();
    if seg_norm <= 1e-12 {
        return (0.0, 0.0);
    }
    (dot / (seg_norm * tpl_norm), seg_norm)
}

fn compute_rr_and_med31(peaks: &Peaks, fs_f: f64) -> (Vec<f64>, Vec<f64>) {
    let n = peaks.len();
    let step_ms = 1000.0 / fs_f;
    let mut rr = Vec::with_capacity(n.saturating_sub(1));
    for i in 0..n.saturating_sub(1) {
        rr.push((peaks.pos(i + 1) - peaks.pos(i)) * step_ms);
    }
    let med31 = rolling_median(&rr, MEDIAN_WIN);
    (rr, med31)
}

fn prune_short_rr_artifacts(
    peaks: &mut Peaks,
    bp: &[f64],
    tpl: &[f64],
    tpl_norm: f64,
    half_w: usize,
    fs_f: f64,
    med31: &[f64],
) -> bool {
    let n = peaks.len();
    if n < 2 {
        return false;
    }
    let is_art = |ncc: f64, norm: f64| -> bool {
        ncc < 0.45 || norm > 4.5 * tpl_norm || norm < 0.20 * tpl_norm
    };
    let step_ms = 1000.0 / fs_f;
    let mut keep = vec![true; n];
    let mut dropped_any = false;
    let mut prev_k = 0usize;
    for cur in 1..n {
        let rr_ms = (peaks.pos(cur) - peaks.pos(prev_k)) * step_ms;
        let med = med31[prev_k];
        let check = rr_ms < 300.0 || (med.is_finite() && rr_ms < 360.0 && rr_ms < 0.60 * med);
        if check {
            let (ncc_a, norm_a) = ncc_at(bp, peaks.index[prev_k] as usize, tpl, tpl_norm, half_w);
            let (ncc_b, norm_b) = ncc_at(bp, peaks.index[cur] as usize, tpl, tpl_norm, half_w);
            let art_a = is_art(ncc_a, norm_a);
            let art_b = is_art(ncc_b, norm_b);
            if art_a && !art_b {
                keep[prev_k] = false;
                dropped_any = true;
                prev_k = cur;
            } else if !art_a && art_b {
                keep[cur] = false;
                dropped_any = true;
            } else if art_a && art_b && rr_ms < 300.0 {
                if ncc_a < 0.30 && ncc_b < 0.30 {
                    keep[prev_k] = false;
                    keep[cur] = false;
                } else if ncc_a < ncc_b {
                    keep[prev_k] = false;
                    prev_k = cur;
                } else {
                    keep[cur] = false;
                }
                dropped_any = true;
            } else {
                prev_k = cur;
            }
        } else {
            prev_k = cur;
        }
    }
    if dropped_any {
        let mut w = 0usize;
        for i in 0..n {
            if keep[i] {
                peaks.index[w] = peaks.index[i];
                peaks.frac[w] = peaks.frac[i];
                w += 1;
            }
        }
        peaks.index.truncate(w);
        peaks.frac.truncate(w);
    }
    dropped_any
}

// ---------------------------------------------------------------------------
// 离线整段主实现（单段有限输入）
// ---------------------------------------------------------------------------

fn build_usable_mask_6s(env: &[f64], p: &Params, scratch: &mut Vec<f64>) -> Vec<bool> {
    let n = env.len();
    let mut usable = vec![false; n];
    if n < 16 {
        return usable;
    }
    let win = p.noise_win;
    let stride = p.noise_stride;
    if n <= win {
        if pctl_ratio(env, 97.0, 20.0, scratch) >= NOISE_P97_P20_THR {
            usable.fill(true);
        }
        return usable;
    }
    let mut s = 0usize;
    while s + win <= n {
        if pctl_ratio(&env[s..s + win], 97.0, 20.0, scratch) >= NOISE_P97_P20_THR {
            usable[s..s + win].fill(true);
        }
        s += stride;
    }
    if s < n && pctl_ratio(&env[n - win..n], 97.0, 20.0, scratch) >= NOISE_P97_P20_THR {
        usable[n - win..n].fill(true);
    }
    usable
}

fn detect_rpeaks_finite(mv: &[f32], p: &Params) -> Peaks {
    let n = mv.len();
    if n < p.min_window.max(32) {
        return Peaks::default();
    }

    let x: Vec<f64> = mv.iter().map(|&v| v as f64).collect();
    let mut ext = Vec::new();
    let mut bp = Vec::new();
    bandpass_filtfilt_into(p, &x, &mut bp, &mut ext);
    drop(x);

    let mut pos_scratch = Vec::with_capacity(4096);
    let mut neg_scratch = Vec::with_capacity(4096);
    let (p_hi, n_hi) = polarity_98_levels(&bp, &mut pos_scratch, &mut neg_scratch);
    let pol = pol_sign(p_hi, n_hi);

    let mut absdiff = Vec::with_capacity(n);
    absdiff.push(0.0);
    for i in 1..n {
        absdiff.push((bp[i] - bp[i - 1]).abs());
    }

    let mut pre = Vec::new();
    let mut env = Vec::new();
    moving_avg_centered_into(&absdiff, p.integ_w, &mut env, &mut pre);

    let mut bg_raw = Vec::new();
    moving_avg_centered_into(&env, p.bg_w, &mut bg_raw, &mut pre);
    for (v, &br) in bg_raw.iter_mut().zip(&env) {
        // 复用 bg_raw 缓冲区存放裁剪结果，少一次大数组分配
        *v = br.min(4.0 * (*v).max(1e-12));
    }
    let mut bg_env = Vec::new();
    moving_avg_centered_into(&bg_raw, p.bg_w, &mut bg_env, &mut pre);
    drop(bg_raw);
    drop(pre);

    let mut scratch = Vec::with_capacity(p.noise_win);
    let usable = build_usable_mask_6s(&env, p, &mut scratch);

    let mut max_idx = Vec::with_capacity(n / 16);
    local_maxima_1d(&env, &mut max_idx);
    let mut sel_idx = Vec::with_capacity(max_idx.len() / 2);
    let mut order_sc = Vec::new();
    let mut keep_sc = Vec::new();
    select_by_peak_distance_clustered(&max_idx, &env, p.min_dist, &mut sel_idx, &mut order_sc, &mut keep_sc);

    let mut raw_cands: Vec<(usize, f64, f64)> = Vec::with_capacity(sel_idx.len());
    for best in sel_idx {
        if !usable[best] {
            continue;
        }
        let mx_s = max_absdiff_around(&absdiff, best, p.slope_half_w);
        raw_cands.push((best, env[best], mx_s));
    }
    if raw_cands.is_empty() {
        return Peaks::default();
    }

    // 惰性初始化：找第一个可用且非平坦的 2s 窗
    let mut init_max = 0.0_f64;
    let mut init_med = 0.0_f64;
    let mut s0 = 0usize;
    while s0 < n {
        let s1 = (s0 + p.init_block).min(n);
        if usable[s0..s1].iter().any(|&u| u) {
            let mx = env[s0..s1].iter().copied().fold(0.0_f64, f64::max);
            if mx > 1e-12 {
                init_max = mx;
                init_med = median_vec(&env[s0..s1], &mut scratch);
                break;
            }
        }
        s0 = s1;
    }
    if init_max <= 1e-12 {
        return Peaks::default();
    }

    let mut qrs_buf = Ring8::new((init_max * 0.5).max(1e-12));
    let mut noise_buf = Ring8::new(init_med);
    let mut rr_buf = Ring8::new(0.800 * p.fs);

    let mut accepted: Vec<usize> = Vec::with_capacity(raw_cands.len() / 2);
    let mut skipped: Vec<(usize, f64, f64)> = Vec::new();
    let mut prev_slope = 0.0_f64;

    for &(c, h, slope) in &raw_cands {
        let st = hamilton_thresholds(p, &qrs_buf, &noise_buf, &rr_buf, bg_env[c]);

        // 1) Search-back
        if let Some(&last_c) = accepted.last() {
            let rr_exp = st.rr_med.clamp(0.450 * p.fs, 1.500 * p.fs);
            if (c - last_c) as f64 > 1.5 * rr_exp {
                let sb_thr = (0.50 * st.thr).max(1.5 * bg_env[c]);
                let mut best_sb: Option<(usize, f64, f64)> = None;
                for &(sc, sh, ss) in &skipped {
                    if sc > last_c + p.min_dist && sc + p.min_dist < c && sh > sb_thr {
                        if is_double_or_twave(
                            sc - last_c,
                            sh,
                            ss,
                            st.rr_med,
                            st.has_rr,
                            st.q_med,
                            prev_slope,
                            p.twave_samples,
                        ) {
                            continue;
                        }
                        if best_sb.map_or(true, |b| sh > b.1) {
                            best_sb = Some((sc, sh, ss));
                        }
                    }
                }
                if let Some((sc, sh, ss)) = best_sb {
                    push_rr_if_plausible(p, &mut rr_buf, (sc - last_c) as f64);
                    accepted.push(sc);
                    qrs_buf.push(if qrs_buf.len >= 8 { sh.min(3.5 * st.q_med) } else { sh });
                    prev_slope = ss;
                }
            }
        }

        // 2) 主判决
        if h > st.thr {
            let reject = if let Some(&last_c) = accepted.last() {
                is_double_or_twave(
                    c - last_c,
                    h,
                    slope,
                    st.rr_med,
                    st.has_rr,
                    st.q_med,
                    prev_slope,
                    p.twave_samples,
                )
            } else {
                false
            };
            if reject {
                noise_buf.push(h);
                skipped.push((c, h, slope));
            } else {
                if let Some(&last_c) = accepted.last() {
                    push_rr_if_plausible(p, &mut rr_buf, (c - last_c) as f64);
                }
                accepted.push(c);
                qrs_buf.push(if qrs_buf.len >= 8 { h.min(3.5 * st.q_med) } else { h });
                prev_slope = slope;
                skipped.clear();
            }
        } else {
            noise_buf.push(h);
            skipped.push((c, h, slope));
        }
    }

    // 阶段 1 精定位
    let mut peaks = Peaks {
        index: Vec::with_capacity(accepted.len()),
        frac: Vec::with_capacity(accepted.len()),
    };
    let mut last_pos: Option<f64> = None;
    for c in accepted {
        let lo = c.saturating_sub(p.half_refine_s1);
        let hi = (c + p.half_refine_s1 + 1).min(n);
        let (idx, frac) = refine_peak_pol(&bp, lo, hi, pol);
        let pos = idx as f64 + frac as f64;
        if let Some(prev) = last_pos {
            if pos - prev < p.min_dist as f64 {
                continue;
            }
        }
        peaks.index.push(idx);
        peaks.frac.push(frac);
        last_pos = Some(pos);
    }

    // 释放 Stage-1 大临时向量，再进入 Stage-2
    drop(absdiff);
    drop(env);
    drop(bg_env);
    drop(usable);
    drop(raw_cands);

    if peaks.len() < STAGE2_MIN_PEAKS || bp.len() < 64 {
        return peaks;
    }

    let (mut rr, mut med31) = compute_rr_and_med31(&peaks, p.fs);
    let Some((tpl, tpl_norm)) = build_qrs_template(&bp, &peaks, &med31, p.fs, p.tpl_half_w) else {
        return peaks;
    };

    // 阶段 2a：短 RR (<300 ms 或 <0.60×med31 且 <360 ms) 模板一致性剪枝
    if prune_short_rr_artifacts(&mut peaks, &bp, &tpl, tpl_norm, p.tpl_half_w, p.fs, &med31) {
        if peaks.len() < STAGE2_MIN_PEAKS {
            return peaks;
        }
        let next = compute_rr_and_med31(&peaks, p.fs);
        rr = next.0;
        med31 = next.1;
    }

    // 阶段 2b：长缺口 NCC 模板回捞
    let mut rescued: Vec<(u32, f32)> = Vec::new();
    let mut cands: Vec<(usize, f64)> = Vec::new();
    let mut picked: Vec<usize> = Vec::new();
    for i in 0..rr.len() {
        let r = rr[i];
        let med = med31[i];
        if !r.is_finite() || !med.is_finite() || r <= GAP_RATIO_TRIGGER * med || r > GAP_MAX_MS {
            continue;
        }
        let gap_min_dist =
            round_ties_even_usize((0.55 * med).clamp(MIN_RR_MS, 420.0) * p.fs / 1000.0, p.min_dist);
        let p0 = peaks.index[i] as usize + gap_min_dist;
        let p1 = (peaks.index[i + 1] as usize).saturating_sub(gap_min_dist);
        if p1 <= p0 + 4 {
            continue;
        }
        cands.clear();
        for c in p0..=p1 {
            let (ncc, seg_norm) = ncc_at(&bp, c, &tpl, tpl_norm, p.tpl_half_w);
            if ncc >= GAP_NCC_THR && seg_norm >= 0.25 * tpl_norm && seg_norm <= 4.0 * tpl_norm {
                let (n_l, _) = ncc_at(&bp, c - 1, &tpl, tpl_norm, p.tpl_half_w);
                let (n_r, _) = ncc_at(&bp, c + 1, &tpl, tpl_norm, p.tpl_half_w);
                if ncc >= n_l && ncc > n_r {
                    cands.push((c, ncc));
                }
            }
        }
        cands.sort_by(|a, b| cmp_f64(&b.1, &a.1));
        picked.clear();
        for &(c, _) in &cands {
            if picked.iter().all(|&q| q.abs_diff(c) >= gap_min_dist) {
                picked.push(c);
            }
        }
        for &c in &picked {
            let lo = c.saturating_sub(p.half_refine_s2);
            let hi = (c + p.half_refine_s2 + 1).min(bp.len());
            rescued.push(refine_peak_pol(&bp, lo, hi, pol));
        }
    }

    if rescued.is_empty() {
        return peaks;
    }

    let mut all_peaks: Vec<(u32, f32)> = Vec::with_capacity(peaks.len() + rescued.len());
    all_peaks.extend(peaks.index.iter().copied().zip(peaks.frac.iter().copied()));
    all_peaks.extend(rescued);
    all_peaks.sort_by(|a, b| cmp_f64(&(a.0 as f64 + a.1 as f64), &(b.0 as f64 + b.1 as f64)));

    let mut out = Peaks {
        index: Vec::with_capacity(all_peaks.len()),
        frac: Vec::with_capacity(all_peaks.len()),
    };
    let mut last_pos: Option<f64> = None;
    for (idx, frac) in all_peaks {
        let pos = idx as f64 + frac as f64;
        if let Some(prev) = last_pos {
            if pos - prev < p.min_dist as f64 {
                continue;
            }
        }
        out.index.push(idx);
        out.frac.push(frac);
        last_pos = Some(pos);
    }
    out
}

/// 整段离线检测。`mv` 为 mV（或任意线性尺度）浮点样本，`fs` 采样率（ER1 = 125）。
///
/// 若输入包含 `NaN`/`Inf`，自动按有限连续段切分并恢复全局样本下标，保证非有限输入不污染 IIR。
pub fn detect_rpeaks(mv: &[f32], fs: u32) -> Peaks {
    let fs_f = if fs == 0 { DEFAULT_FS } else { fs as f64 };
    let p = Params::design(fs_f);
    if mv.len() < p.min_window.max(32) {
        return Peaks::default();
    }

    if mv.iter().all(|v| v.is_finite()) {
        return detect_rpeaks_finite(mv, &p);
    }

    let mut out = Peaks::default();
    let mut i = 0usize;
    let n = mv.len();
    while i < n {
        while i < n && !mv[i].is_finite() {
            i += 1;
        }
        let s = i;
        while i < n && mv[i].is_finite() {
            i += 1;
        }
        if i - s >= p.min_window.max(32) {
            let sub = detect_rpeaks_finite(&mv[s..i], &p);
            for (&idx, &frac) in sub.index.iter().zip(&sub.frac) {
                out.index.push(idx + s as u32);
                out.frac.push(frac);
            }
        }
    }
    out
}

/// 若调用方直接拿到原始 ADC（含 [`PAD_ADC`] 哨兵）时可按 [`Record::to_mv`] 转为 0.0 后送入；
/// 这里保留与内部零值段兼容的不变量（`PAD_ADC` 无须特殊分支，噪声门控会跳过零信号段）。
#[allow(dead_code)]
fn _pad_adc_sentinel_note() -> i16 {
    PAD_ADC
}

// ---------------------------------------------------------------------------
// 流式检测器（Stage-1 实时核心，供 `ecg-ffi` 与分块回归测试使用）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct PeakPos {
    base: i64,
    frac: f64,
}

#[derive(Clone, Debug)]
struct StreamWorkspace {
    ext: Vec<f64>,
    bp: Vec<f64>,
    absdiff: Vec<f64>,
    pre: Vec<f64>,
    env: Vec<f64>,
    bg_raw: Vec<f64>,
    bg_env: Vec<f64>,
    sort_scratch: Vec<f64>,
    pos_lvl: Vec<f64>,
    neg_lvl: Vec<f64>,
    max_idx: Vec<usize>,
    sel_idx: Vec<usize>,
    order: Vec<usize>,
    keep: Vec<bool>,
}

impl StreamWorkspace {
    fn new() -> Self {
        Self {
            ext: Vec::with_capacity(BUF_CAP + 2 * EDGE_MAX),
            bp: Vec::with_capacity(BUF_CAP),
            absdiff: Vec::with_capacity(BUF_CAP),
            pre: Vec::with_capacity(BUF_CAP + 1),
            env: Vec::with_capacity(BUF_CAP),
            bg_raw: Vec::with_capacity(BUF_CAP),
            bg_env: Vec::with_capacity(BUF_CAP),
            sort_scratch: Vec::with_capacity(BUF_CAP),
            pos_lvl: Vec::with_capacity(BUF_CAP),
            neg_lvl: Vec::with_capacity(BUF_CAP),
            max_idx: Vec::with_capacity(BUF_CAP / 8),
            sel_idx: Vec::with_capacity(BUF_CAP / 16),
            order: Vec::with_capacity(64),
            keep: Vec::with_capacity(64),
        }
    }
}

struct Detector {
    p: Params,
    ws: StreamWorkspace,
    buf: Vec<f64>,
    buf_start: i64,
    eval_until_abs: i64,
    has_last_accepted: bool,
    last_accepted_abs: i64,
    has_last_emit: bool,
    last_emit: f64,
    last_usable: bool,
    seeded: bool,
    qrs_buf: Ring8,
    noise_buf: Ring8,
    rr_buf: Ring8,
    prev_slope: f64,
    pol_pos_ema: f64,
    pol_neg_ema: f64,
    skipped: Vec<(i64, f64, f64)>,
    peaks: Vec<PeakPos>,
    rr: Vec<f64>,
    rr_abs: Vec<f64>,
}

impl Detector {
    fn new(fs: u32) -> Self {
        let fs_f = if fs == 0 { DEFAULT_FS } else { fs as f64 };
        let p = Params::design(fs_f);
        Self {
            p,
            ws: StreamWorkspace::new(),
            buf: Vec::with_capacity(BUF_CAP),
            buf_start: 0,
            eval_until_abs: -1,
            has_last_accepted: false,
            last_accepted_abs: 0,
            has_last_emit: false,
            last_emit: 0.0,
            last_usable: false,
            seeded: false,
            qrs_buf: Ring8::new(1e-12),
            noise_buf: Ring8::new(0.0),
            rr_buf: Ring8::new(0.800 * fs_f),
            prev_slope: 0.0,
            pol_pos_ema: 0.0,
            pol_neg_ema: 0.0,
            skipped: Vec::new(),
            peaks: Vec::new(),
            rr: Vec::new(),
            rr_abs: Vec::new(),
        }
    }

    fn clear_state(&mut self) {
        self.buf.clear();
        self.buf_start = 0;
        self.eval_until_abs = -1;
        self.has_last_accepted = false;
        self.last_accepted_abs = 0;
        self.has_last_emit = false;
        self.last_emit = 0.0;
        self.last_usable = false;
        self.seeded = false;
        self.qrs_buf.reset(1e-12);
        self.noise_buf.reset(0.0);
        self.rr_buf.reset(0.800 * self.p.fs);
        self.prev_slope = 0.0;
        self.pol_pos_ema = 0.0;
        self.pol_neg_ema = 0.0;
        self.skipped.clear();
    }

    fn trim(&mut self) {
        if self.buf.len() > self.p.buffer_samples {
            let cut = self.buf.len() - self.p.buffer_samples;
            self.buf.drain(..cut);
            self.buf_start += cut as i64;
        }
        let keep_skipped_from = (self.buf_start + self.buf.len() as i64) - (3.0 * self.p.fs).round() as i64;
        self.skipped.retain(|&(sc, _, _)| sc >= keep_skipped_from);
    }

    fn push_one_chunk(&mut self, mv: &[f32]) {
        if mv.is_empty() {
            return;
        }
        if mv.iter().any(|v| !v.is_finite()) {
            self.clear_state();
            return;
        }
        if self.buf.len() + mv.len() > BUF_CAP {
            let need = (self.buf.len() + mv.len() - BUF_CAP).min(self.buf.len());
            self.buf.drain(..need);
            self.buf_start += need as i64;
        }
        self.buf.extend(mv.iter().map(|&v| v as f64));

        let wn = self.buf.len();
        if wn < self.p.min_window {
            return;
        }
        let p = self.p;
        let w0_abs = self.buf_start;
        let now_abs = w0_abs + wn as i64 - 1;
        let ready_max_abs = now_abs - p.post_ctx as i64;

        let ws = &mut self.ws;
        bandpass_filtfilt_into(&p, &self.buf[..wn], &mut ws.bp, &mut ws.ext);

        ws.absdiff.resize(wn, 0.0);
        ws.absdiff[0] = 0.0;
        for i in 1..wn {
            ws.absdiff[i] = (ws.bp[i] - ws.bp[i - 1]).abs();
        }
        moving_avg_centered_into(&ws.absdiff[..wn], p.integ_w, &mut ws.env, &mut ws.pre);
        // 流式使用因果尾随背景均值：避免未来块长度差异改变 bg_env
        moving_avg_causal_into(&ws.env[..wn], p.bg_w, &mut ws.bg_raw, &mut ws.pre);
        for (v, &e) in ws.bg_raw.iter_mut().zip(&ws.env[..wn]) {
            *v = e.min(4.0 * (*v).max(1e-12));
        }
        moving_avg_causal_into(&ws.bg_raw[..wn], p.bg_w, &mut ws.bg_env, &mut ws.pre);

        // 噪声门控（6 s 窗 p97/p20 >= 3.80；裁掉两端 filtfilt 瞬态边避免白噪边界振铃抬高 p97）
        if wn >= 16 {
            let trim_e = if wn >= 4 * p.edge + 32 { p.edge } else { 0 };
            let ratio = pctl_ratio(&ws.env[trim_e..wn - trim_e], 97.0, 20.0, &mut ws.sort_scratch);
            self.last_usable = ratio >= NOISE_P97_P20_THR;
        }
        if !self.last_usable {
            self.trim();
            return;
        }

        // 平滑导联主极性估计
        let (p_hi, n_hi) = polarity_98_levels(&ws.bp[..wn], &mut ws.pos_lvl, &mut ws.neg_lvl);
        if self.pol_pos_ema == 0.0 && self.pol_neg_ema == 0.0 {
            self.pol_pos_ema = p_hi;
            self.pol_neg_ema = n_hi;
        } else {
            self.pol_pos_ema = 0.9 * self.pol_pos_ema + 0.1 * p_hi;
            self.pol_neg_ema = 0.9 * self.pol_neg_ema + 0.1 * n_hi;
        }
        let pol = pol_sign(self.pol_pos_ema, self.pol_neg_ema);

        // 惰性初始化（等满 init_block=2s 或缓冲开始滑动，避免首块过短）
        if !self.seeded {
            if wn < p.init_block && w0_abs == 0 {
                self.trim();
                return;
            }
            let init_max = ws.env[..wn].iter().copied().fold(0.0_f64, f64::max);
            if init_max <= 1e-12 {
                self.trim();
                return;
            }
            let init_med = median_vec(&ws.env[..wn], &mut ws.sort_scratch);
            self.qrs_buf.reset((init_max * 0.5).max(1e-12));
            self.noise_buf.reset(init_med);
            self.seeded = true;
        }

        local_maxima_1d(&ws.env[..wn], &mut ws.max_idx);
        select_by_peak_distance_clustered(
            &ws.max_idx,
            &ws.env[..wn],
            p.min_dist,
            &mut ws.sel_idx,
            &mut ws.order,
            &mut ws.keep,
        );

        let mut emit_peak = |det_rel: usize| {
            let lo = det_rel.saturating_sub(p.half_refine_s1);
            let hi = (det_rel + p.half_refine_s1 + 1).min(wn);
            let (rel_idx, off_frac) = refine_peak_pol(&ws.bp[..wn], lo, hi, pol);
            let base = w0_abs + rel_idx as i64;
            let abs_idx = base as f64 + off_frac as f64;
            if self.has_last_emit && abs_idx < self.last_emit + p.min_dist as f64 {
                return;
            }
            let mut rr = f64::NAN;
            if self.has_last_emit {
                rr = (abs_idx - self.last_emit) / p.fs * 1000.0;
                if rr < MIN_RR_MS {
                    return;
                }
                if rr > MAX_RR_MS {
                    rr = f64::NAN;
                }
            }
            self.last_emit = abs_idx;
            self.has_last_emit = true;
            self.peaks.push(PeakPos {
                base,
                frac: off_frac as f64,
            });
            if rr.is_finite() {
                self.rr.push(rr);
                self.rr_abs.push(abs_idx);
            }
        };

        for &best in &ws.sel_idx {
            let c_abs = w0_abs + best as i64;
            if c_abs > ready_max_abs {
                break;
            }
            if c_abs <= self.eval_until_abs {
                continue;
            }
            self.eval_until_abs = c_abs;

            let h = ws.env[best];
            let slope = max_absdiff_around(&ws.absdiff[..wn], best, p.slope_half_w);
            let st = hamilton_thresholds(&p, &self.qrs_buf, &self.noise_buf, &self.rr_buf, ws.bg_env[best]);

            // 1) Search-back
            if self.has_last_accepted && c_abs > self.last_accepted_abs {
                let dt_gap = (c_abs - self.last_accepted_abs) as f64;
                let rr_exp = st.rr_med.clamp(0.450 * p.fs, 1.500 * p.fs);
                if dt_gap > 1.5 * rr_exp {
                    let sb_thr = (0.50 * st.thr).max(1.5 * ws.bg_env[best]);
                    let mut best_sb: Option<(i64, f64, f64)> = None;
                    for &(sc, sh, ss) in &self.skipped {
                        if sc > self.last_accepted_abs + p.min_dist as i64
                            && sc + p.min_dist as i64 <= c_abs
                            && sh > sb_thr
                            && sc >= w0_abs
                        {
                            let dt = (sc - self.last_accepted_abs) as usize;
                            if is_double_or_twave(
                                dt,
                                sh,
                                ss,
                                st.rr_med,
                                st.has_rr,
                                st.q_med,
                                self.prev_slope,
                                p.twave_samples,
                            ) {
                                continue;
                            }
                            if best_sb.map_or(true, |b| sh > b.1) {
                                best_sb = Some((sc, sh, ss));
                            }
                        }
                    }
                    if let Some((sc, sh, ss)) = best_sb {
                        let rr_s = (sc - self.last_accepted_abs) as f64;
                        push_rr_if_plausible(&p, &mut self.rr_buf, rr_s);
                        self.last_accepted_abs = sc;
                        self.qrs_buf
                            .push(if self.qrs_buf.len >= 8 { sh.min(3.5 * st.q_med) } else { sh });
                        self.prev_slope = ss;
                        emit_peak((sc - w0_abs) as usize);
                    }
                }
            }

            // 2) 主判决
            if h > st.thr {
                let reject = if self.has_last_accepted && c_abs >= self.last_accepted_abs {
                    is_double_or_twave(
                        (c_abs - self.last_accepted_abs) as usize,
                        h,
                        slope,
                        st.rr_med,
                        st.has_rr,
                        st.q_med,
                        self.prev_slope,
                        p.twave_samples,
                    )
                } else {
                    false
                };
                if reject {
                    self.noise_buf.push(h);
                    self.skipped.push((c_abs, h, slope));
                } else {
                    if self.has_last_accepted && c_abs > self.last_accepted_abs {
                        let rr_s = (c_abs - self.last_accepted_abs) as f64;
                        push_rr_if_plausible(&p, &mut self.rr_buf, rr_s);
                    }
                    self.last_accepted_abs = c_abs;
                    self.has_last_accepted = true;
                    self.qrs_buf
                        .push(if self.qrs_buf.len >= 8 { h.min(3.5 * st.q_med) } else { h });
                    self.prev_slope = slope;
                    self.skipped.clear();
                    emit_peak(best);
                }
            } else {
                self.noise_buf.push(h);
                self.skipped.push((c_abs, h, slope));
            }
        }

        self.trim();
    }

    fn push(&mut self, mv: &[f32]) {
        let max_step = (self.p.buffer_samples / 2).max(64);
        if mv.len() <= max_step {
            self.push_one_chunk(mv);
        } else {
            for sub in mv.chunks(max_step) {
                self.push_one_chunk(sub);
            }
        }
    }

    fn finish(self) -> (Peaks, Vec<f64>) {
        let mut out = Peaks {
            index: Vec::with_capacity(self.peaks.len()),
            frac: Vec::with_capacity(self.peaks.len()),
        };
        for pk in &self.peaks {
            out.index.push(pk.base as u32);
            out.frac.push(pk.frac as f32);
        }
        (out, self.rr)
    }
}

/// 一个已产出的逐拍结果（流式接口用）。
#[derive(Clone, Copy, Debug)]
pub struct StreamBeat {
    /// 与上一拍的 RR 间期（毫秒）
    pub rr_ms: f64,
    /// 本拍绝对样本序号（四舍五入，便于和波形对齐）
    pub peak_sample_index: i64,
    /// 瞬时心率 = 60000 / rr_ms
    pub hr_bpm: f64,
    /// 抛物线插值得到的亚采样小数部分（约 -0.5..0.5）
    pub peak_frac: f32,
}

/// 流式 R 峰检测器：喂一块、取一批。
///
/// 运行阶段 1（8–20 Hz + Hamilton 8 拍中位 + 6 s `p97/p20` 噪声门控），
/// 供 iOS 实时 BLE 桥接与 FFI 使用；与离线 [`detect_rpeaks`] 相比仅省略需要全段上下文的阶段-2 模板回捞。
pub struct StreamDetector {
    d: Detector,
    cursor: usize,
    total_peaks: i64,
}

impl StreamDetector {
    /// `fs` 传 0 表示用默认 125 Hz。
    pub fn new(fs: u32) -> Self {
        Self {
            d: Detector::new(fs),
            cursor: 0,
            total_peaks: 0,
        }
    }

    /// 喂一块样本（mV；ADC 原始值也可以，算法对幅度尺度不敏感）。
    ///
    /// 块内出现 NaN/Inf 时整块作废并重置检测器。
    pub fn push(&mut self, mv: &[f32]) {
        let before = self.d.peaks.len();
        self.d.push(mv);
        self.total_peaks += (self.d.peaks.len() - before) as i64;
    }

    /// 取走自上次调用以来新产生的 RR（按时间顺序）。
    pub fn take_beats(&mut self) -> Vec<StreamBeat> {
        let mut out = Vec::with_capacity(self.d.rr.len().saturating_sub(self.cursor));
        for i in self.cursor..self.d.rr.len() {
            let rr_ms = self.d.rr[i];
            let abs_idx = self.d.rr_abs[i];
            let rounded = abs_idx.round();
            out.push(StreamBeat {
                rr_ms,
                peak_sample_index: rounded as i64,
                hr_bpm: 60000.0 / rr_ms,
                peak_frac: (abs_idx - rounded) as f32,
            });
        }
        self.cursor = self.d.rr.len();
        if self.cursor == self.d.rr.len() && self.d.rr.len() > STREAM_COMPACT_AT {
            self.d.rr.clear();
            self.d.rr_abs.clear();
            self.cursor = 0;
        }
        out
    }

    /// 上一次检测窗口的噪声门控结论：`true` = 有可用周期性 QRS，`false` = 纯噪声。
    pub fn signal_usable(&self) -> bool {
        self.d.last_usable
    }

    /// 累计检出的峰数（含未产生 RR 的第一拍与漏拍）。
    pub fn peak_count(&self) -> i64 {
        self.total_peaks
    }

    /// 当前保留的原始样本数（调试用）。
    pub fn buffered_samples(&self) -> usize {
        self.d.buf.len()
    }

    /// 标记数据不连续（断线重连 / 波形缺口）：清空波形状态，
    /// 之后第一拍不再跨缺口算 RR。
    ///
    /// 调用前请先 [`take_beats`](Self::take_beats)，否则未取走的 RR 会丢。
    pub fn mark_gap(&mut self) {
        self.d.clear_state();
    }
}

/// 按 `chunk` 个样本分块喂入流式检测器 [`StreamDetector`]。
pub fn detect_rpeaks_chunked(mv: &[f32], fs: u32, chunk: usize) -> Peaks {
    detect_rpeaks_with_rr(mv, fs, chunk).0
}

/// 同 [`detect_rpeaks_chunked`]，同时返回流式 RR 序列（ms；与 [`StreamDetector`] 逐拍对齐）。
pub fn detect_rpeaks_with_rr(mv: &[f32], fs: u32, chunk: usize) -> (Peaks, Vec<f64>) {
    let chunk = chunk.max(1);
    let mut det = Detector::new(fs);
    for c in mv.chunks(chunk) {
        det.push(c);
    }
    det.finish()
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn params() -> Params {
        Params::design(125.0)
    }

    struct Lcg(u64);
    impl Lcg {
        fn new(seed: u64) -> Self {
            Self(seed)
        }
        fn next(&mut self) -> f64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 33) as f64) / ((1u64 << 31) as f64)
        }
    }

    fn synth_ecg(fs: u32, secs: f64, hr_bpm: f64, amp_mv: f32) -> Vec<f32> {
        let n = (fs as f64 * secs).round() as usize;
        let period = fs as f64 * 60.0 / hr_bpm;
        let half_qrs = 0.030 * fs as f64;
        (0..n)
            .map(|i| {
                let beat_k = ((i as f64 - 0.5 * period) / period).round().max(0.0);
                let center = (beat_k + 0.5) * period;
                let dist = (i as f64 - center).abs();
                let qrs = if dist < half_qrs {
                    amp_mv as f64 * (1.0 - dist / half_qrs)
                } else {
                    0.0
                };
                // 微弱 T 波（约 QRS 后 200 ms，正相宽缓）
                let t_center = center + 0.200 * fs as f64;
                let dt_t = (i as f64 - t_center) / (0.060 * fs as f64);
                let twave = amp_mv as f64 * 0.18 * (-0.5 * dt_t * dt_t).exp();
                (qrs + twave) as f32
            })
            .collect()
    }

    #[test]
    fn derived_constants_match_rus2_design() {
        let p = params();
        assert_eq!(p.integ_w, 10); // 80 ms @ 125 Hz
        assert_eq!(p.bg_w, 312); // 2500 ms = 312.5 -> 312
        assert_eq!(p.min_dist, 30); // 240 ms @ 125 Hz -> 250 bpm 上限
        assert_eq!(p.twave_samples, 45); // 360 ms @ 125 Hz
        assert_eq!(p.half_refine_s1, 10); // 80 ms @ 125 Hz
        assert_eq!(p.half_refine_s2, 6); // 48 ms @ 125 Hz
        assert_eq!(p.tpl_half_w, 10); // 80 ms @ 125 Hz -> 21 点模板
        assert_eq!(p.post_ctx, 35); // 280 ms >= min_dist
        assert_eq!(p.buffer_samples, 750); // 6 s @ 125 Hz
        assert_eq!(p.edge, 21);
        assert_eq!(p.n_sections, 3);
    }

    #[test]
    fn bandpass_dc_gain_is_zero() {
        let p = params();
        let x = vec![2.5_f64; 128];
        let mut out = Vec::new();
        let mut ext = Vec::new();
        bandpass_filtfilt_into(&p, &x, &mut out, &mut ext);
        for v in &out {
            assert!(v.abs() < 1e-12, "DC leak: {v}");
        }
    }

    #[test]
    fn select_by_peak_distance_clustered_matches_global() {
        let mut rng = Lcg::new(0x9e37_79b9_7f4a_7c15);
        for &mindist in &[1usize, 5, 15, 30] {
            let x: Vec<f64> = (0..600).map(|_| rng.next() * 10.0).collect();
            let mut max_idx = Vec::new();
            local_maxima_1d(&x, &mut max_idx);

            // 朴素全局版本
            let m = max_idx.len();
            let mut g_order: Vec<usize> = (0..m).collect();
            g_order.sort_by(|&a, &b| cmp_f64(&x[max_idx[b]], &x[max_idx[a]]));
            let mut g_keep = vec![true; m];
            for &idx in &g_order {
                if !g_keep[idx] {
                    continue;
                }
                let mut j = idx;
                while j > 0 {
                    j -= 1;
                    if max_idx[idx] - max_idx[j] < mindist {
                        g_keep[j] = false;
                    } else {
                        break;
                    }
                }
                let mut j = idx + 1;
                while j < m && max_idx[j] - max_idx[idx] < mindist {
                    g_keep[j] = false;
                    j += 1;
                }
            }
            let expected: Vec<usize> = max_idx
                .iter()
                .enumerate()
                .filter(|(i, _)| g_keep[*i])
                .map(|(_, &v)| v)
                .collect();

            let mut got = Vec::new();
            let mut o = Vec::new();
            let mut k = Vec::new();
            select_by_peak_distance_clustered(&max_idx, &x, mindist, &mut got, &mut o, &mut k);
            assert_eq!(got, expected, "mindist={mindist}");
        }
    }

    #[test]
    fn high_hr_205bpm_not_clipped() {
        // 205 bpm -> RR = 292.68 ms，旧版 300 ms 封顶在 197.4 bpm 会腰斩
        let sig = synth_ecg(125, 20.0, 205.0, 1.5);
        let want_rr = 60_000.0 / 205.0;

        for (label, pk) in [
            ("offline", detect_rpeaks(&sig, 125)),
            ("stream", detect_rpeaks_chunked(&sig, 125, 25)),
        ] {
            assert!(
                pk.len() >= 60,
                "{label}: 205 bpm x 20s 期望 >= 60 拍，实际 {}",
                pk.len()
            );
            let mut rrs: Vec<f64> = (1..pk.len())
                .map(|i| (pk.pos(i) - pk.pos(i - 1)) * 8.0)
                .collect();
            let mut s = Vec::new();
            let med_rr = median_vec(&rrs, &mut s);
            assert!(
                (med_rr - want_rr).abs() < 2.0,
                "{label}: 中位 RR {med_rr:.2} ms vs 期望 {want_rr:.2} ms"
            );
            rrs.clear();
        }
    }

    #[test]
    fn motion_spike_does_not_suppress_adjacent_beats() {
        // 150 bpm 心电中每 4 s 注入 8 mV 大尖峰：不应把邻近正常 R 峰压死
        let mut sig = synth_ecg(125, 24.0, 150.0, 1.2);
        for k in 1..6 {
            let idx = k * 500 + 17;
            if idx + 1 < sig.len() {
                sig[idx] = 8.0;
                sig[idx + 1] = -6.0;
            }
        }
        let pk = detect_rpeaks(&sig, 125);
        let max_rr = (1..pk.len())
            .map(|i| (pk.pos(i) - pk.pos(i - 1)) * 8.0)
            .fold(0.0_f64, f64::max);
        assert!(pk.len() >= 55, "期望 >=55 拍，实际 {}", pk.len());
        assert!(max_rr < 900.0, "运动尖峰导致周边漏检，max_rr={max_rr:.1} ms");
    }

    #[test]
    fn amplitude_scale_invariance() {
        let base = synth_ecg(125, 16.0, 72.0, 1.0);
        let tiny: Vec<f32> = base.iter().map(|&v| v * 1e-3).collect();
        let huge: Vec<f32> = base.iter().map(|&v| v * 1e3).collect();
        let p0 = detect_rpeaks(&base, 125);
        let p1 = detect_rpeaks(&tiny, 125);
        let p2 = detect_rpeaks(&huge, 125);
        assert!(p0.len() >= 15);
        assert_eq!(p0.index, p1.index);
        assert_eq!(p0.index, p2.index);
    }

    #[test]
    fn empty_and_short_inputs_do_not_panic() {
        assert!(detect_rpeaks(&[], 125).is_empty());
        assert!(detect_rpeaks(&[0.0; 10], 125).is_empty());
        assert!(detect_rpeaks_chunked(&[0.0; 10], 125, 1).is_empty());
    }

    #[test]
    fn non_finite_input_resets_and_is_empty() {
        let mut mv = vec![0.0_f32; 500];
        mv[499] = f32::NAN;
        assert!(detect_rpeaks(&mv, 125).is_empty());
        assert!(detect_rpeaks_chunked(&mv, 125, 125).is_empty());
    }
}
