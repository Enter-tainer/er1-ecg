//! 早搏分析（L1 `events.ectopic_class` 等 & L2 汇总；TECH-114）。
//!
//! 纯 Rust 零外部依赖实现（兼容 native / `wasm32` / `--no-default-features`）：
//! 1. **基线漂移消除 & 快速 O(n) 预筛（`eval_mask`）**：用 0.67 s 双向滑窗均值去基线，
//!    利用滑窗 QRS 相关性 + 幅度 + 局部 RR 快速跳过 > 80% 明显正常窦性拍，将 24h 耗时压到 < 150 ms。
//! 2. **局部正常模板 & 移位对齐**：在 `k±30` 邻域优先取最多 21 个正常窦性拍逐点中位数模板，
//!    在 `±2` 采样点（`±16 ms @125 Hz`）内搜索最大 Pearson 相关以对齐轻微 R 峰抖动。
//! 3. **`EctopyNet v3` int8 推理（内嵌 `ectopy_v3.q8`，28.2 KiB）**：
//!    输入 `[beat_norm, template_norm, diff_norm]` (`[3, 76]`) + 12 维表格特征（RR 比值、代偿间期、
//!    相关系数、QRS 宽度比、显著度比、局部噪声 RMS），输出 `[N, PAC, PVC, Artifact]` 概率。
//! 4. **Bigeminy-Safe `Context-SQI` + `v4.1` 序列门控**：
//!    - 邻居相关性 `ctx_corr_p75` 与基线噪声 `ctx_base_rms` 排除运动伪迹，但不误杀二联律（邻居仅取 ±1..±4 中高相关窦性背景 75 分位）；
//!    - 间位/裂隙伪差拦截与连续运行识别（二联律/成对/短阵连续拍免予单拍急促/重整抑制）。
//!
//! 结果仅作趋势观察标识（`PVC_like` / `PAC_like`），非临床诊断结论。

use crate::rr::{rolling_median, MEDIAN_WIN};
use crate::types::{Beats, EctopicClass};

const TARGET_FS: f64 = 125.0;
const STEP_MS: f64 = 1000.0 / TARGET_FS; // 8.0 ms
const WIN_PRE: usize = 30; // -240 ms
const WIN_POST: usize = 45; // +360 ms
const WIN_LEN: usize = WIN_PRE + WIN_POST + 1; // 76
const QRS_LO: usize = WIN_PRE - 15; // 15
const QRS_HI: usize = WIN_PRE + 16; // 46 (exclusive, len 31)
const QRS_LEN: usize = QRS_HI - QRS_LO; // 31
const TMPL_NEIGHBORS: usize = 30;
const MAX_TMPL_BEATS: usize = 21;

const WEIGHTS_Q8: &[u8] = include_bytes!("ectopy_v3.q8");

struct Q8Layer {
    out_ch: usize,
    in_flat: usize,
    biases: Vec<f32>,
    weights: Vec<f32>, // [out_ch * in_flat], dequantized (q8 * scale)
}

impl Q8Layer {
    fn parse(bytes: &[u8], off: &mut usize, out_ch: usize, in_flat: usize) -> Self {
        let mut read_f32_vec = |n: usize| -> Vec<f32> {
            let need = n * 4;
            assert!(*off + need <= bytes.len(), "ectopy_v3.q8 truncated (f32)");
            let mut v = Vec::with_capacity(n);
            for i in 0..n {
                let b: [u8; 4] = bytes[*off + i * 4..*off + (i + 1) * 4].try_into().unwrap();
                v.push(f32::from_le_bytes(b));
            }
            *off += need;
            v
        };

        let scales = read_f32_vec(out_ch);
        let biases = read_f32_vec(out_ch);
        let wn = out_ch * in_flat;
        assert!(*off + wn <= bytes.len(), "ectopy_v3.q8 truncated (i8)");
        let qslice = &bytes[*off..*off + wn];
        *off += wn;

        let mut weights = Vec::with_capacity(wn);
        for o in 0..out_ch {
            let sc = scales[o];
            let base = o * in_flat;
            for j in 0..in_flat {
                weights.push((qslice[base + j] as i8) as f32 * sc);
            }
        }
        Self {
            out_ch,
            in_flat,
            biases,
            weights,
        }
    }

    fn conv1d_relu(
        &self,
        input: &[f32], // [cin, lin]
        cin: usize,
        lin: usize,
        k: usize,
        stride: usize,
        pad: usize,
        out: &mut Vec<f32>, // [self.out_ch, lout]
    ) -> usize {
        debug_assert_eq!(self.in_flat, cin * k);
        debug_assert!(self.in_flat <= 160);
        let lout = (lin + 2 * pad - k) / stride + 1;
        out.resize(self.out_ch * lout, 0.0);
        let mut patch = [0.0f32; 160];
        let in_flat = self.in_flat;
        for t in 0..lout {
            let base_pos = (t * stride) as isize - pad as isize;
            for c in 0..cin {
                let in_c = &input[c * lin..(c + 1) * lin];
                let p_c = &mut patch[c * k..(c + 1) * k];
                for ki in 0..k {
                    let idx = base_pos + ki as isize;
                    p_c[ki] = if idx >= 0 && (idx as usize) < lin {
                        in_c[idx as usize]
                    } else {
                        0.0
                    };
                }
            }
            let p_slice = &patch[..in_flat];
            for o in 0..self.out_ch {
                let w_o = &self.weights[o * in_flat..(o + 1) * in_flat];
                let mut acc = self.biases[o];
                for j in 0..in_flat {
                    acc += w_o[j] * p_slice[j];
                }
                out[o * lout + t] = if acc > 0.0 { acc } else { 0.0 };
            }
        }
        lout
    }

    fn linear(&self, input: &[f32], relu: bool, out: &mut [f32]) {
        debug_assert_eq!(input.len(), self.in_flat);
        debug_assert_eq!(out.len(), self.out_ch);
        for o in 0..self.out_ch {
            let w_o = &self.weights[o * self.in_flat..(o + 1) * self.in_flat];
            let mut acc = self.biases[o];
            for j in 0..self.in_flat {
                acc += w_o[j] * input[j];
            }
            out[o] = if relu && acc < 0.0 { 0.0 } else { acc };
        }
    }
}

/// 解量化后的 `EctopyNet v3` 模型与推理缓冲。
struct EctopyNet {
    tau_pac: f32,
    tau_pvc: f32,
    c1: Q8Layer,
    c2: Q8Layer,
    c3: Q8Layer,
    c4: Q8Layer,
    t1: Q8Layer,
    t2: Q8Layer,
    f1: Q8Layer,
    f2: Q8Layer,
}

struct InferScratch {
    b1: Vec<f32>,
    b2: Vec<f32>,
    b3: Vec<f32>,
    b4: Vec<f32>,
    t1_out: [f32; 32],
    feat: [f32; 128],
    f1_out: [f32; 48],
}

impl InferScratch {
    fn new() -> Self {
        Self {
            b1: Vec::with_capacity(24 * 38),
            b2: Vec::with_capacity(32 * 19),
            b3: Vec::with_capacity(48 * 10),
            b4: Vec::with_capacity(48 * 10),
            t1_out: [0.0; 32],
            feat: [0.0; 128],
            f1_out: [0.0; 48],
        }
    }
}

impl EctopyNet {
    fn load() -> Self {
        let bytes = WEIGHTS_Q8;
        assert!(bytes.len() >= 16 && &bytes[0..4] == b"ECNN", "invalid ectopy_v3.q8 magic");
        let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        assert_eq!(version, 1, "unsupported ectopy_v3.q8 version");
        let tau_pac = f32::from_le_bytes(bytes[8..12].try_into().unwrap());
        let tau_pvc = f32::from_le_bytes(bytes[12..16].try_into().unwrap());
        let mut off = 16;

        let c1 = Q8Layer::parse(bytes, &mut off, 24, 3 * 7);
        let c2 = Q8Layer::parse(bytes, &mut off, 32, 24 * 5);
        let c3 = Q8Layer::parse(bytes, &mut off, 48, 32 * 5);
        let c4 = Q8Layer::parse(bytes, &mut off, 48, 48 * 3);
        let t1 = Q8Layer::parse(bytes, &mut off, 32, 12);
        let t2 = Q8Layer::parse(bytes, &mut off, 32, 32);
        let f1 = Q8Layer::parse(bytes, &mut off, 48, 128);
        let f2 = Q8Layer::parse(bytes, &mut off, 4, 48);
        assert_eq!(off, bytes.len(), "ectopy_v3.q8 trailing bytes");

        Self {
            tau_pac,
            tau_pvc,
            c1,
            c2,
            c3,
            c4,
            t1,
            t2,
            f1,
            f2,
        }
    }

    fn forward_logits(&self, wave: &[f32; 3 * WIN_LEN], tab: &[f32; 12], sc: &mut InferScratch) -> [f32; 4] {
        let l1 = self.c1.conv1d_relu(wave, 3, WIN_LEN, 7, 2, 3, &mut sc.b1);
        let l2 = self.c2.conv1d_relu(&sc.b1, 24, l1, 5, 2, 2, &mut sc.b2);
        let l3 = self.c3.conv1d_relu(&sc.b2, 32, l2, 5, 2, 2, &mut sc.b3);
        let l4 = self.c4.conv1d_relu(&sc.b3, 48, l3, 3, 1, 1, &mut sc.b4);

        // GlobalAvgPool(48) + GlobalMaxPool(48)
        for c in 0..48 {
            let row = &sc.b4[c * l4..(c + 1) * l4];
            let mut sum = 0.0f32;
            let mut mx = f32::NEG_INFINITY;
            for &v in row {
                sum += v;
                if v > mx {
                    mx = v;
                }
            }
            sc.feat[c] = sum / (l4 as f32);
            sc.feat[48 + c] = mx;
        }

        self.t1.linear(tab, true, &mut sc.t1_out);
        self.t2.linear(&sc.t1_out, true, &mut sc.feat[96..128]);
        self.f1.linear(&sc.feat, true, &mut sc.f1_out);
        let mut logits = [0.0f32; 4];
        self.f2.linear(&sc.f1_out, false, &mut logits);
        logits
    }

    fn forward_probs(&self, wave: &[f32; 3 * WIN_LEN], tab: &[f32; 12], sc: &mut InferScratch) -> [f32; 4] {
        softmax4(self.forward_logits(wave, tab, sc))
    }
}

#[inline]
fn softmax4(logits: [f32; 4]) -> [f32; 4] {
    let mx = logits[0].max(logits[1]).max(logits[2]).max(logits[3]);
    let mut e = [
        (logits[0] - mx).exp(),
        (logits[1] - mx).exp(),
        (logits[2] - mx).exp(),
        (logits[3] - mx).exp(),
    ];
    let s = (e[0] + e[1] + e[2] + e[3]).max(1e-12);
    for v in &mut e {
        *v /= s;
    }
    e
}

/// 双边 0.67 s 滑动平均去基线漂移（O(n) f64 滑窗积分，无额外大数组分配）。
fn hp_remove_baseline(mv: &[f32], half: usize) -> Vec<f32> {
    let n = mv.len();
    if n == 0 {
        return Vec::new();
    }
    let clean = |v: f32| -> f64 {
        if v.is_finite() {
            v as f64
        } else {
            0.0
        }
    };
    let mut out = Vec::with_capacity(n);
    let init_hi = (half + 1).min(n);
    let mut sum: f64 = 0.0;
    for &v in &mv[0..init_hi] {
        sum += clean(v);
    }
    for i in 0..n {
        if i > half {
            sum -= clean(mv[i - half - 1]);
        }
        if i > 0 && i + half < n {
            sum += clean(mv[i + half]);
        }
        let lo = i.saturating_sub(half);
        let hi = (i + half + 1).min(n);
        let ma = sum / (hi - lo) as f64;
        out.push((clean(mv[i]) - ma) as f32);
    }
    out
}

/// 非 125 Hz 输入时线性重采样到 125 Hz（ER1 为 125 Hz，直接跳过）。
fn resample_linear_to_125(mv: &[f32], fs: u32) -> Vec<f32> {
    let n = mv.len();
    if n <= 1 || fs == 0 || fs == 125 {
        return mv.to_vec();
    }
    let ratio = fs as f64 / TARGET_FS;
    let out_len = (((n - 1) as f64) / ratio).floor() as usize + 1;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = i as f64 * ratio;
        let lo = (src.floor() as usize).min(n - 1);
        let hi = (lo + 1).min(n - 1);
        let f = (src - lo as f64) as f32;
        let a = if mv[lo].is_finite() { mv[lo] } else { 0.0 };
        let b = if mv[hi].is_finite() { mv[hi] } else { a };
        out.push(a + (b - a) * f);
    }
    out
}

#[inline]
fn pearson_1d(a: &[f32], b: &[f32]) -> f64 {
    let n = a.len().min(b.len());
    if n == 0 {
        return 0.0;
    }
    let mut sa = 0.0f64;
    let mut sb = 0.0f64;
    for i in 0..n {
        sa += a[i] as f64;
        sb += b[i] as f64;
    }
    let ma = sa / n as f64;
    let mb = sb / n as f64;
    let mut num = 0.0f64;
    let mut da2 = 0.0f64;
    let mut db2 = 0.0f64;
    for i in 0..n {
        let da = a[i] as f64 - ma;
        let db = b[i] as f64 - mb;
        num += da * db;
        da2 += da * da;
        db2 += db * db;
    }
    let den = (da2 * db2).sqrt();
    if den <= 1e-12 {
        0.0
    } else {
        (num / den).clamp(-1.0, 1.0)
    }
}

#[inline]
fn slice_ptp(s: &[f32]) -> f64 {
    let mut lo = f32::INFINITY;
    let mut hi = f32::NEG_INFINITY;
    for &v in s {
        if v < lo {
            lo = v;
        }
        if v > hi {
            hi = v;
        }
    }
    if hi.is_finite() && lo.is_finite() {
        (hi - lo) as f64
    } else {
        0.0
    }
}

fn median_f64(buf: &mut Vec<f64>) -> f64 {
    let n = buf.len();
    if n == 0 {
        return 0.0;
    }
    let cmp = |a: &f64, b: &f64| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal);
    let (left, hi, _) = buf.select_nth_unstable_by(n / 2, cmp);
    let hi_val = *hi;
    if n % 2 == 1 {
        hi_val
    } else {
        let lo_val = left.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        0.5 * (lo_val + hi_val)
    }
}

fn median_f32(buf: &mut Vec<f32>) -> f32 {
    let n = buf.len();
    if n == 0 {
        return 0.0;
    }
    let cmp = |a: &f32, b: &f32| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal);
    let (left, hi, _) = buf.select_nth_unstable_by(n / 2, cmp);
    let hi_val = *hi;
    if n % 2 == 1 {
        hi_val
    } else {
        let lo_val = left.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        0.5 * (lo_val + hi_val)
    }
}

/// NumPy 默认线性插值分位数（`0..=100`）。
fn percentile_linear(buf: &mut Vec<f64>, q_pct: f64, default_val: f64) -> f64 {
    let n = buf.len();
    if n == 0 {
        return default_val;
    }
    buf.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let pos = (q_pct / 100.0) * ((n - 1) as f64);
    let lo = (pos.floor() as usize).min(n - 1);
    let hi = (pos.ceil() as usize).min(n - 1);
    let frac = pos - lo as f64;
    buf[lo] * (1.0 - frac) + buf[hi] * frac
}

fn measure_qrs_width_ms(win76: &[f32; WIN_LEN]) -> f64 {
    let mut base_buf = Vec::with_capacity(22);
    base_buf.extend_from_slice(&win76[0..10]);
    base_buf.extend_from_slice(&win76[64..76]);
    let base = median_f32(&mut base_buf) as f64;

    let mut qrs = [0.0f64; QRS_LEN];
    let mut center = 0usize;
    let mut peak = -1.0f64;
    for i in 0..QRS_LEN {
        let v = (win76[QRS_LO + i] as f64 - base).abs();
        qrs[i] = v;
        if v > peak {
            peak = v;
            center = i;
        }
    }
    if peak < 1e-6 {
        return 0.0;
    }
    let thresh = 0.20 * peak;
    let mut left = center;
    while left > 0 && qrs[left] > thresh {
        left -= 1;
    }
    let mut right = center;
    let hi_idx = QRS_LEN - 1;
    while right < hi_idx && qrs[right] > thresh {
        right += 1;
    }
    (right - left) as f64 * STEP_MS
}

#[inline]
fn max_corr_shift(hp: &[f32], center: usize, tmpl_qrs: &[f32; QRS_LEN]) -> (i32, f64) {
    let n_samp = hp.len();
    let mut best_d = 0i32;
    let mut best_r = -2.0f64;
    for d in -2isize..=2isize {
        let lo = center as isize + d - 15;
        let hi = center as isize + d + 16;
        if lo < 0 || (hi as usize) > n_samp {
            continue;
        }
        let seg = &hp[lo as usize..hi as usize];
        let r = pearson_1d(seg, tmpl_qrs);
        if r > best_r {
            best_r = r;
            best_d = d as i32;
        }
    }
    (best_d, best_r)
}

#[inline]
fn rms_f32(s: &[f32]) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let mut sum2 = 0.0f64;
    for &v in s {
        let x = v as f64;
        sum2 += x * x;
    }
    (sum2 / s.len() as f64).sqrt()
}

struct CandPred {
    k: usize,
    raw_hit: u8, // 0=N, 1=PAC, 2=PVC
    pre1: f32,
    pre2: f32,
    post1: f32,
    prom: f32,
    p_pvc: f32,
    prev_corr: f32,
    ctx_base_rms: f32,
    beat_base_rms: f32,
}

/// 在已检出的 R 峰 + RR 序列上标注早搏（`PVC_like` / `PAC_like`）与波形质量列。
///
/// 原地修改 `beats.beats[k]` 中的：
/// `morph_corr`, `prominence_ratio`, `qrs_width_ms`, `ectopic_class`, `ectopic_rule`,
/// `ectopic_reliable`, `artifact_suspect`, `artifact_evaluated`。
pub fn annotate_ectopy(mv: &[f32], fs: u32, beats: &mut Beats) {
    let n = beats.beats.len();
    if n < 10 || mv.len() < WIN_LEN + 10 {
        return;
    }

    let ratio = if fs == 0 || fs == 125 {
        1.0
    } else {
        fs as f64 / TARGET_FS
    };
    let hp = if ratio == 1.0 {
        hp_remove_baseline(mv, 42)
    } else {
        let resampled = resample_linear_to_125(mv, fs);
        hp_remove_baseline(&resampled, 42)
    };
    let n_samp = hp.len();
    if n_samp < WIN_LEN + 10 {
        return;
    }

    let mut p_int = Vec::with_capacity(n);
    let mut peaks_pos = Vec::with_capacity(n);
    for b in &beats.beats {
        let pos = (b.peak_index as f64 + b.peak_frac as f64) / ratio;
        peaks_pos.push(pos);
        p_int.push(pos.round() as isize);
    }

    let mut rr_edges = Vec::with_capacity(n - 1);
    for i in 0..n - 1 {
        rr_edges.push((peaks_pos[i + 1] - peaks_pos[i]) * STEP_MS);
    }
    let med_edges = rolling_median(&rr_edges, MEDIAN_WIN);

    let mut rr_pre_beat = vec![0.0f64; n];
    let mut med_beat = vec![0.0f64; n];
    rr_pre_beat[0] = rr_edges[0];
    med_beat[0] = med_edges[0];
    for i in 1..n {
        rr_pre_beat[i] = rr_edges[i - 1];
        med_beat[i] = med_edges[i - 1];
    }

    let mut in_bounds = vec![false; n];
    let mut is_norm_tmpl = vec![false; n];
    let mut qrs_ptps = vec![0.0f64; n];
    let mut c_safe = vec![WIN_PRE; n];

    for k in 0..n {
        let pk = p_int[k];
        let ib = pk >= (WIN_PRE + 2) as isize && (pk as usize + WIN_POST + 3) <= n_samp;
        in_bounds[k] = ib;
        let cs = pk.clamp(WIN_PRE as isize, (n_samp - WIN_POST - 1) as isize) as usize;
        c_safe[k] = cs;
        let qrs = &hp[cs - 15..cs + 16];
        qrs_ptps[k] = slice_ptp(qrs);
        if ib {
            let rpre = rr_pre_beat[k] / med_beat[k].max(1.0);
            is_norm_tmpl[k] = (250.0..=2500.0).contains(&rr_pre_beat[k])
                && (0.85..=1.15).contains(&rpre);
        }
    }

    let med_ptp_all = rolling_median(&qrs_ptps, MEDIAN_WIN);

    // 滑窗计算每拍与周围 ±10 拍 QRS 均值的 fast_corr，O(n * 31) 且零大内存分配
    let mut fast_corr = vec![0.0f64; n];
    let mut qrs_sum = [0.0f64; QRS_LEN];
    let init_hi = 11.min(n);
    for j in 0..init_hi {
        let cs = c_safe[j];
        let q = &hp[cs - 15..cs + 16];
        for p in 0..QRS_LEN {
            qrs_sum[p] += q[p] as f64;
        }
    }
    let mut local_mean = [0.0f32; QRS_LEN];
    for k in 0..n {
        if k > 10 {
            let cs = c_safe[k - 11];
            let q = &hp[cs - 15..cs + 16];
            for p in 0..QRS_LEN {
                qrs_sum[p] -= q[p] as f64;
            }
        }
        if k > 0 && k + 10 < n {
            let cs = c_safe[k + 10];
            let q = &hp[cs - 15..cs + 16];
            for p in 0..QRS_LEN {
                qrs_sum[p] += q[p] as f64;
            }
        }
        let lo_m = k.saturating_sub(10);
        let hi_m = (k + 11).min(n);
        let cnt_m = (hi_m - lo_m).saturating_sub(1).max(1) as f64;
        let cs = c_safe[k];
        let q = &hp[cs - 15..cs + 16];
        for p in 0..QRS_LEN {
            local_mean[p] = ((qrs_sum[p] - q[p] as f64) / cnt_m) as f32;
        }
        fast_corr[k] = pearson_1d(q, &local_mean);
    }

    let mut eval_mask = vec![false; n];
    for k in 1..n - 1 {
        if !in_bounds[k] {
            continue;
        }
        let med_k = med_beat[k].max(1.0);
        let ratio_pre = rr_pre_beat[k] / med_k;
        let rr_pre2_b = if k >= 2 { rr_edges[k - 2] } else { rr_pre_beat[k] };
        let rr_post_b = rr_edges[k];
        let ratio_post = rr_post_b / med_k;
        let jump_pre_b = (rr_pre_beat[k] - rr_pre2_b) / med_k;
        let mptp = med_ptp_all[k].max(0.05);

        let is_eval = ratio_pre < 0.90
            || ratio_post > 1.15
            || jump_pre_b < -0.10
            || fast_corr[k] < 0.92
            || qrs_ptps[k] < 0.65 * mptp
            || qrs_ptps[k] > 1.45 * mptp;
        eval_mask[k] = is_eval;
        if !is_eval {
            beats.beats[k].artifact_evaluated = true;
            beats.beats[k].artifact_suspect = false;
        }
    }

    let net = EctopyNet::load();
    let mut sc = InferScratch::new();
    let mut neigh: Vec<usize> = Vec::with_capacity(MAX_TMPL_BEATS);
    let mut col_buf: Vec<f32> = Vec::with_capacity(MAX_TMPL_BEATS);
    let mut ptp_buf: Vec<f64> = Vec::with_capacity(MAX_TMPL_BEATS);
    let mut corr_buf: Vec<f64> = Vec::with_capacity(8);
    let mut base_buf: Vec<f64> = Vec::with_capacity(7);

    let mut cands: Vec<CandPred> = Vec::new();

    for k in 1..n - 1 {
        if !eval_mask[k] {
            continue;
        }

        let med_rr = med_edges[k - 1].max(1.0);
        let rr_pre1 = rr_edges[k - 1];
        let rr_pre2 = if k >= 2 { rr_edges[k - 2] } else { rr_pre1 };
        let rr_post1 = rr_edges[k];
        let rr_post2 = if k + 1 < n - 1 { rr_edges[k + 1] } else { rr_post1 };

        let lo_j = k.saturating_sub(TMPL_NEIGHBORS);
        let hi_j = (k + TMPL_NEIGHBORS + 1).min(n);

        neigh.clear();
        for dist in 1..=TMPL_NEIGHBORS {
            if k >= dist && k - dist >= lo_j && is_norm_tmpl[k - dist] {
                neigh.push(k - dist);
                if neigh.len() >= MAX_TMPL_BEATS {
                    break;
                }
            }
            if k + dist < hi_j && is_norm_tmpl[k + dist] {
                neigh.push(k + dist);
                if neigh.len() >= MAX_TMPL_BEATS {
                    break;
                }
            }
        }
        if neigh.len() < 5 {
            neigh.clear();
            for dist in 1..=TMPL_NEIGHBORS {
                if k >= dist && k - dist >= lo_j && in_bounds[k - dist] {
                    neigh.push(k - dist);
                    if neigh.len() >= MAX_TMPL_BEATS {
                        break;
                    }
                }
                if k + dist < hi_j && in_bounds[k + dist] {
                    neigh.push(k + dist);
                    if neigh.len() >= MAX_TMPL_BEATS {
                        break;
                    }
                }
            }
        }
        if neigh.is_empty() {
            continue;
        }

        let mut tmpl = [0.0f32; WIN_LEN];
        for t in 0..WIN_LEN {
            col_buf.clear();
            for &j in &neigh {
                let csj = c_safe[j];
                col_buf.push(hp[csj - WIN_PRE + t]);
            }
            tmpl[t] = median_f32(&mut col_buf);
        }

        let mut tmpl_qrs = [0.0f32; QRS_LEN];
        tmpl_qrs.copy_from_slice(&tmpl[QRS_LO..QRS_HI]);
        let tmpl_ptp = slice_ptp(&tmpl_qrs);
        let scale = (tmpl_ptp / 2.0).max(0.15);

        ptp_buf.clear();
        for &j in &neigh {
            ptp_buf.push(qrs_ptps[j]);
        }
        let med_qrs_ptp = median_f64(&mut ptp_buf);

        let c = c_safe[k];
        let (best_d, best_corr) = max_corr_shift(&hp, c, &tmpl_qrs);
        let win_lo = (c as isize + best_d as isize - WIN_PRE as isize) as usize;
        let mut win_shift = [0.0f32; WIN_LEN];
        win_shift.copy_from_slice(&hp[win_lo..win_lo + WIN_LEN]);

        let beat_ptp = slice_ptp(&win_shift[QRS_LO..QRS_HI]);
        let prom_ratio = (beat_ptp / med_qrs_ptp.max(0.05)).clamp(0.0, 5.0);
        let beat_w_ms = measure_qrs_width_ms(&win_shift);
        let tmpl_w_ms = measure_qrs_width_ms(&tmpl);
        let qrs_w_ratio = (beat_w_ms / tmpl_w_ms.max(24.0)).clamp(0.2, 5.0);

        let f_pre1 = (rr_pre1 / med_rr).clamp(0.2, 3.0) as f32;
        let f_pre2 = (rr_pre2 / med_rr).clamp(0.2, 3.0) as f32;
        let f_post1 = (rr_post1 / med_rr).clamp(0.2, 3.0) as f32;
        let f_post2 = (rr_post2 / med_rr).clamp(0.2, 3.0) as f32;
        let comp_idx = ((rr_pre1 + rr_post1) / (2.0 * med_rr)).clamp(0.2, 3.0) as f32;
        let jump_pre = ((rr_pre1 - rr_pre2) / med_rr).clamp(-2.0, 2.0) as f32;
        let diff_post_pre = ((rr_post1 - rr_pre1) / med_rr).clamp(-2.0, 2.0) as f32;
        let med_s = (med_rr / 1000.0).clamp(0.2, 3.0) as f32;

        let is_cand_v2 = f_pre1 < 0.90
            || f_post1 > 1.15
            || jump_pre < -0.10
            || best_corr < 0.88
            || qrs_w_ratio > 1.30
            || prom_ratio < 0.55;

        if !is_cand_v2 {
            let b = &mut beats.beats[k];
            b.morph_corr = Some(best_corr as f32);
            b.prominence_ratio = Some(prom_ratio as f32);
            b.qrs_width_ms = Some(beat_w_ms as f32);
            b.artifact_evaluated = true;
            b.artifact_suspect = !(0.45..=3.2).contains(&prom_ratio);
            b.ectopic_reliable = Some(true);
            continue;
        }

        // Context-SQI v4 (only computed for v2 candidates)
        let mut prev_corr = 1.0f64;
        let mut prev_prom = 1.0f64;
        corr_buf.clear();
        for off in [-4isize, -3, -2, -1, 1, 2, 3, 4] {
            let j = k as isize + off;
            if j >= 0 && (j as usize) < n && in_bounds[j as usize] {
                let ju = j as usize;
                let (_, r) = max_corr_shift(&hp, c_safe[ju], &tmpl_qrs);
                corr_buf.push(r);
                if off == -1 {
                    prev_corr = r;
                    prev_prom = qrs_ptps[ju] / med_qrs_ptp.max(0.05);
                }
            }
        }
        let ctx_corr_p75 = percentile_linear(&mut corr_buf, 75.0, 1.0);

        base_buf.clear();
        let b_lo = k.saturating_sub(3);
        let b_hi = (k + 4).min(n);
        for j in b_lo..b_hi {
            if in_bounds[j] {
                let csj = c_safe[j];
                let seg = &hp[csj - WIN_PRE..csj - WIN_PRE + 15];
                base_buf.push(rms_f32(seg) / scale);
            }
        }
        let ctx_base_rms = percentile_linear(&mut base_buf, 75.0, 0.0);

        let beat_base_rms = rms_f32(&win_shift[0..15]).max(rms_f32(&win_shift[64..76])) / scale;

        let prev_spike = prev_corr < 0.50 && (prev_prom > 2.0 || prev_prom < 0.45);
        let sqi_clean_v4 = ctx_corr_p75 >= 0.82
            && ctx_base_rms <= 0.32
            && (0.45..=3.2).contains(&prom_ratio)
            && !prev_spike;

        if !sqi_clean_v4 {
            let b = &mut beats.beats[k];
            b.morph_corr = Some(best_corr as f32);
            b.prominence_ratio = Some(prom_ratio as f32);
            b.qrs_width_ms = Some(beat_w_ms as f32);
            b.artifact_evaluated = true;
            b.artifact_suspect = true;
            b.ectopic_reliable = Some(false);
            continue;
        }

        let mut wave = [0.0f32; 3 * WIN_LEN];
        let scale_f = scale as f32;
        for t in 0..WIN_LEN {
            let bn = (win_shift[t] / scale_f).clamp(-6.0, 6.0);
            let tn = (tmpl[t] / scale_f).clamp(-6.0, 6.0);
            let dn = (bn - tn).clamp(-6.0, 6.0);
            wave[t] = bn;
            wave[WIN_LEN + t] = tn;
            wave[2 * WIN_LEN + t] = dn;
        }

        // noise_rms over beat_norm[0..18] ++ beat_norm[52..76] (len 42)
        let mut nsum = 0.0f64;
        for t in 0..18 {
            let v = wave[t] as f64;
            nsum += v * v;
        }
        for t in 52..WIN_LEN {
            let v = wave[t] as f64;
            nsum += v * v;
        }
        let noise_rms = (nsum / 42.0).sqrt().clamp(0.0, 3.0) as f32;

        let tab = [
            f_pre1,
            f_pre2,
            f_post1,
            f_post2,
            comp_idx,
            jump_pre,
            diff_post_pre,
            med_s,
            best_corr as f32,
            qrs_w_ratio as f32,
            prom_ratio as f32,
            noise_rms,
        ];

        let probs = net.forward_probs(&wave, &tab, &mut sc);
        let is_art = probs[3] >= 0.45;

        let b = &mut beats.beats[k];
        b.morph_corr = Some(best_corr as f32);
        b.prominence_ratio = Some(prom_ratio as f32);
        b.qrs_width_ms = Some(beat_w_ms as f32);
        b.artifact_evaluated = true;
        b.artifact_suspect = is_art;
        b.ectopic_reliable = Some(true);

        let mut raw_hit = 0u8;
        if !is_art {
            let p_pac = probs[1];
            let p_pvc = probs[2];
            if p_pvc >= net.tau_pvc && p_pvc >= p_pac {
                raw_hit = 2;
            } else if p_pac >= net.tau_pac && p_pac > p_pvc {
                raw_hit = 1;
            }
        }

        cands.push(CandPred {
            k,
            raw_hit,
            pre1: f_pre1,
            pre2: f_pre2,
            post1: f_post1,
            prom: prom_ratio as f32,
            p_pvc: probs[2],
            prev_corr: prev_corr as f32,
            ctx_base_rms: ctx_base_rms as f32,
            beat_base_rms: beat_base_rms as f32,
        });
    }

    // Sequential v4.1 gate
    let mut prev_accepted_k: isize = -10;
    let mut prev_k_seen: isize = -10;

    for i in 0..cands.len() {
        let c = &cands[i];
        let k = c.k as isize;
        if k <= prev_k_seen {
            prev_accepted_k = -10;
        }
        prev_k_seen = k;

        if c.raw_hit == 0 {
            continue;
        }

        let is_run_cont = k == prev_accepted_k + 1;
        let next_same_run = i + 1 < cands.len()
            && cands[i + 1].k as isize == k + 1
            && cands[i + 1].raw_hit == c.raw_hit;

        let rule: &'static str;
        let cls: EctopicClass;

        if c.raw_hit == 2 {
            if !(c.pre1 < 0.88 || is_run_cont) {
                continue;
            }
            if (c.pre1 + c.post1) < 1.45
                && !is_run_cont
                && !(next_same_run && c.pre1 < 0.85 * c.pre2 && c.beat_base_rms <= 0.25)
            {
                let interp_ok = c.ctx_base_rms <= 0.14
                    && c.beat_base_rms <= 0.18
                    && c.p_pvc >= 0.92
                    && c.prom <= 2.0
                    && c.pre1 >= 0.42
                    && c.post1 >= 0.42;
                if !interp_ok {
                    continue;
                }
                rule = "ectopy_v3_pvc_interp";
            } else if is_run_cont {
                rule = "ectopy_v3_pvc_run";
            } else {
                rule = "ectopy_v3_pvc";
            }
            cls = EctopicClass::PvcLike;
        } else {
            if !is_run_cont {
                if !(c.pre1 < 0.85 && c.post1 > 1.06 && c.pre1 < 0.88 * c.pre2) {
                    continue;
                }
                if (c.pre1 + c.pre2) < 1.38 && c.pre1 < 0.72 && c.pre2 < 0.78 {
                    continue;
                }
                if c.prev_corr < 0.65 && c.post1 < 1.15 {
                    continue;
                }
                if c.pre1 < 0.45 && c.prev_corr < 0.75 {
                    continue;
                }
                rule = "ectopy_v3_pac";
            } else {
                rule = "ectopy_v3_pac_run";
            }
            cls = EctopicClass::PacLike;
        }

        let b = &mut beats.beats[c.k];
        b.ectopic_class = Some(cls);
        b.ectopic_rule = Some(rule);
        b.ectopic_reliable = Some(true);
        prev_accepted_k = k;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rr::build_beats;
    use crate::types::{Peaks, RecordMeta};

    fn make_sinus_beat(amp_r: f32, width_scale: f32, invert_t: bool) -> [f32; 100] {
        // Peak at index 30 inside a 100-sample interval (800 ms @ 125 Hz).
        let mut seg = [0.0f32; 100];
        for i in 0..100 {
            let dt = (i as f32 - 30.0) / width_scale;
            // P wave around -16, Q -3, R 0, S +3, T +22
            let p = 0.12 * (-((dt + 16.0) / 3.0).powi(2)).exp();
            let q = -0.15 * (-((dt + 2.5) / 1.2).powi(2)).exp();
            let r = amp_r * (-(dt / 1.6).powi(2)).exp();
            let s = -0.22 * (-((dt - 2.6) / 1.4).powi(2)).exp();
            let t_sgn = if invert_t { -1.0 } else { 1.0 };
            let t = t_sgn * 0.28 * (-((dt - 22.0) / 5.5).powi(2)).exp();
            seg[i] = p + q + r + s + t;
        }
        seg
    }

    #[test]
    fn int8_forward_matches_python_golden() {
        let net = EctopyNet::load();
        let mut sc = InferScratch::new();
        let cases: &[(usize, [f32; 228], [f32; 12], [f32; 4], [f32; 4])] = &[
            (
                0,
                [
                    -0.110455, -0.102792, -0.079399, -0.062562, -0.064231, -0.085813, -0.07117,
                    -0.090645, -0.062559, -0.074209, -0.058787, -0.067679, -0.039212, 0.01556,
                    0.07353, 0.171551, 0.150676, 0.051745, 0.050778, 0.005969, -0.065963,
                    -0.114612, -0.12416, -0.129556, -0.14901, -0.141454, -0.24546, -0.191766,
                    0.668181, 1.461794, 1.593983, 0.834544, -0.377962, -0.232479, -0.224205,
                    -0.183471, -0.252133, -0.251502, -0.256731, -0.253286, -0.256509, -0.2222,
                    -0.230566, -0.217986, -0.204227, -0.206641, -0.171102, -0.165482, -0.136,
                    -0.143646, -0.130498, -0.086122, -0.053144, -0.035511, 0.017033, 0.066033,
                    0.138438, 0.174309, 0.284365, 0.349762, 0.443459, 0.508156, 0.541975,
                    0.53987, 0.529108, 0.450421, 0.408235, 0.316788, 0.241227, 0.162448, 0.081328,
                    0.059326, 0.055582, 0.039488, -0.020509, -0.027066, -0.089365, -0.090039,
                    -0.093814, -0.089407, -0.086563, -0.079794, -0.073529, -0.073738, -0.081475,
                    -0.072595, -0.06488, -0.049614, -0.032026, 0.006963, 0.06248, 0.158463,
                    0.167342, 0.161107, 0.101562, 0.027339, -0.021682, -0.090542, -0.115094,
                    -0.129967, -0.124202, -0.142104, -0.179599, -0.239111, 0.264541, 1.247332,
                    1.610244, 1.324761, 0.005508, -0.389756, -0.228158, -0.241303, -0.222451,
                    -0.245594, -0.233945, -0.250147, -0.245556, -0.230303, -0.234015, -0.224176,
                    -0.220175, -0.215487, -0.215229, -0.195786, -0.187684, -0.16645, -0.158035,
                    -0.131255, -0.120449, -0.085482, -0.065743, -0.024933, 0.002775, 0.051951,
                    0.080472, 0.155444, 0.20577, 0.269019, 0.353434, 0.420986, 0.425622, 0.458127,
                    0.418005, 0.332652, 0.311121, 0.243246, 0.189219, 0.143667, 0.104646, 0.070158,
                    0.068353, 0.011357, -0.02109, -0.012753, 0.014416, 0.026845, 0.022332,
                    -0.006019, 0.00236, -0.016907, 0.018916, -0.001614, 0.006092, -0.018065,
                    -0.007187, 0.008597, 0.011049, 0.013088, -0.016666, -0.109363, -0.050784,
                    -0.02137, -0.044281, -0.02407, -0.009066, 0.000411, -0.024808, 0.00065,
                    -0.065861, 0.047346, 0.40364, 0.214462, -0.016261, -0.490217, -0.38347,
                    0.157277, 0.003952, 0.057833, -0.029683, -0.005908, -0.022786, -0.003139,
                    -0.010953, 0.008104, 0.003449, 0.00619, 0.015947, 0.008846, 0.044127,
                    0.030304, 0.051684, 0.022804, 0.027537, 0.045133, 0.067305, 0.049971,
                    0.082776, 0.090966, 0.135663, 0.122358, 0.203893, 0.194317, 0.237689,
                    0.239137, 0.188541, 0.118883, 0.103486, -0.007706, -0.009771, -0.015864,
                    -0.069895, -0.080798, -0.10789, -0.08434, -0.049065, -0.03067, -0.088862,
                    -0.038423,
                ],
                [
                    1.0, 1.0, 0.976744, 0.976744, 0.988372, 0.0, -0.023256, 1.032, 0.953495, 1.5,
                    0.975178, 0.233459,
                ],
                [13.95435, -3.170169, -3.112204, -16.91792],
                [1.0, 0.0, 0.0, 0.0],
            ),
            (
                1,
                [
                    -0.09034, -0.11116, -0.112542, -0.08598, -0.111017, -0.111007, -0.071049,
                    -0.077316, -0.099202, -0.09665, -0.057749, -0.046651, -0.030332, 0.00537,
                    -0.051395, -0.056422, 0.010984, -0.029954, -0.049672, -0.007155, 0.018516,
                    -0.024669, 0.002607, 0.150639, 0.20583, 0.07805, 0.09899, 0.552183, 1.069261,
                    1.540547, 1.789373, 1.703234, 1.278086, 0.633391, 0.046018, -0.205734,
                    -0.215454, -0.26717, -0.266055, -0.202263, -0.191047, -0.206744, -0.226899,
                    -0.212846, -0.21203, -0.224013, -0.231846, -0.234262, -0.21258, -0.219783,
                    -0.240164, -0.236926, -0.225094, -0.248329, -0.246939, -0.247812, -0.252392,
                    -0.255492, -0.265388, -0.270989, -0.251679, -0.231517, -0.262338, -0.263517,
                    -0.23947, -0.212831, -0.196478, -0.206964, -0.191349, -0.129178, -0.082416,
                    -0.029997, 0.03919, 0.098569, 0.130655, 0.147573, -0.089177, -0.083386,
                    -0.065854, -0.075257, -0.067858, -0.056354, -0.052866, -0.050078, -0.053349,
                    -0.040585, -0.037596, -0.037131, -0.050628, -0.030611, -0.006939, -0.032285,
                    -0.047202, -0.056974, -0.057685, -0.058609, -0.070196, -0.071771, 0.051424,
                    0.227344, 0.209292, -0.010109, 0.120985, 0.664209, 1.20838, 1.64038, 1.73526,
                    1.49649, 0.907835, 0.294531, -0.141813, -0.26474, -0.248348, -0.199262,
                    -0.185152, -0.168888, -0.174034, -0.186241, -0.180381, -0.179002, -0.175787,
                    -0.191477, -0.168588, -0.169746, -0.184365, -0.180435, -0.193551, -0.18934,
                    -0.195624, -0.203495, -0.208223, -0.206659, -0.20921, -0.220214, -0.223312,
                    -0.234768, -0.228221, -0.240337, -0.245535, -0.250657, -0.231508, -0.205684,
                    -0.18133, -0.163666, -0.138034, -0.091484, -0.06152, -0.017361, 0.045138,
                    0.090354, 0.135066, 0.156524, -0.001163, -0.027774, -0.046688, -0.010723,
                    -0.043159, -0.054654, -0.018184, -0.027238, -0.045852, -0.056065, -0.020153,
                    -0.00952, 0.020296, 0.035982, -0.044455, -0.024137, 0.058186, 0.02702,
                    0.008012, 0.051454, 0.088712, 0.047101, -0.048818, -0.076705, -0.003462,
                    0.088159, -0.021994, -0.112026, -0.139119, -0.099834, 0.054113, 0.206744,
                    0.37025, 0.33886, 0.187831, 0.059006, 0.032894, -0.067908, -0.080903,
                    -0.033374, -0.017013, -0.020503, -0.046518, -0.033844, -0.036243, -0.032536,
                    -0.063258, -0.064516, -0.028215, -0.039348, -0.046614, -0.047586, -0.029471,
                    -0.044835, -0.038716, -0.041153, -0.043181, -0.035277, -0.042076, -0.036221,
                    -0.023458, 0.008821, -0.016803, -0.012859, -0.007963, -0.007147, -0.015148,
                    -0.043299, -0.053314, -0.037693, -0.020896, -0.012636, -0.005948, 0.008215,
                    -0.004412, -0.008952,
                ],
                [
                    0.992, 1.0, 0.984, 1.0, 0.988, -0.008, -0.008, 1.0, 0.981618, 1.142857,
                    1.039836, 0.166668,
                ],
                [9.589615, -3.243486, -0.443419, -11.70244],
                [0.999954, 3e-06, 4.4e-05, 0.0],
            ),
            (
                2,
                [
                    0.312079, 0.271898, 0.197526, 0.133116, 0.115523, 0.102184, 0.056659, 0.00924,
                    -0.027048, -0.020146, -0.07715, -0.11617, -0.092103, -0.130184, -0.13848,
                    -0.125829, -0.120591, -0.132425, -0.106585, -0.138296, -0.137399, -0.126241,
                    -0.107008, -0.099371, -0.075687, -0.021559, 0.108835, 0.211727, 0.443778,
                    0.806842, 1.026525, 0.781552, 0.327721, -0.60485, -1.090418, -0.948726,
                    -0.954566, -0.993468, -0.942013, -0.78109, -0.605369, -0.476258, -0.388297,
                    -0.259489, -0.228886, -0.188904, -0.195452, -0.19739, -0.152874, -0.163088,
                    -0.227495, -0.169217, -0.236235, -0.219583, -0.183833, -0.115909, -0.074367,
                    0.007405, 0.093667, 0.176412, 0.256079, 0.375811, 0.502171, 0.625555,
                    0.628922, 0.673344, 0.708315, 0.636274, 0.597689, 0.504631, 0.446781,
                    0.355081, 0.275913, 0.210141, 0.199665, 0.13904, -0.097021, -0.088163,
                    -0.092728, -0.085939, -0.090707, -0.075009, -0.071729, -0.070049, -0.075911,
                    -0.063589, -0.059418, -0.02558, -0.015362, 0.015254, 0.055446, 0.133106,
                    0.167548, 0.175373, 0.13459, 0.038512, -0.01259, -0.067193, -0.093721,
                    -0.107692, -0.109348, -0.130181, -0.166938, -0.186505, 0.3308, 1.319649,
                    1.685249, 1.352317, 0.040654, -0.314751, -0.234517, -0.23092, -0.214522,
                    -0.246563, -0.235591, -0.242135, -0.257088, -0.24646, -0.224643, -0.248956,
                    -0.233513, -0.212526, -0.215023, -0.192596, -0.18585, -0.192588, -0.168736,
                    -0.153332, -0.123628, -0.101434, -0.092273, -0.058663, 0.001022, 0.058008,
                    0.095222, 0.145477, 0.213696, 0.265405, 0.31303, 0.32928, 0.324566, 0.318003,
                    0.27106, 0.238615, 0.191593, 0.147766, 0.117712, 0.102682, 0.023602, 0.026783,
                    0.004502, -0.015397, 0.4091, 0.360061, 0.290254, 0.219055, 0.20623, 0.177193,
                    0.128387, 0.079289, 0.048863, 0.043443, -0.017732, -0.09059, -0.076741,
                    -0.145438, -0.193925, -0.258935, -0.288139, -0.307798, -0.241176, -0.176808,
                    -0.124809, -0.059048, -0.013287, 0.008321, 0.033661, 0.108622, 0.275773,
                    0.398233, 0.112979, -0.512807, -0.658724, -0.570765, 0.287067, -0.290099,
                    -0.8559, -0.717806, -0.740044, -0.746905, -0.706422, -0.538956, -0.348281,
                    -0.229798, -0.163653, -0.010533, 0.004627, 0.023622, 0.019571, -0.004795,
                    0.032976, 0.0295, -0.05876, -0.015885, -0.112607, -0.118149, -0.09156,
                    -0.057246, -0.07539, -0.050603, -0.001556, 0.030935, 0.042383, 0.110406,
                    0.189141, 0.296274, 0.304357, 0.355341, 0.437256, 0.397658, 0.406096, 0.356865,
                    0.329068, 0.252399, 0.252311, 0.183358, 0.195163, 0.154437,
                ],
                [
                    0.676471, 1.127451, 0.607843, 1.470588, 0.642157, -0.45098, -0.068627, 0.816,
                    0.785689, 3.25, 1.04332, 0.319517,
                ],
                [-1.799518, 1.833934, 4.735399, -6.831188],
                [0.001374, 0.052009, 0.946608, 9e-06],
            ),
            (
                3,
                [
                    -0.016861, -0.120821, 0.024056, 0.15177, 0.164535, 0.136632, 0.18328, 0.150562,
                    0.096642, 0.181326, 0.250113, 0.278247, 0.296259, 0.39793, 0.630634, 0.820269,
                    0.926582, 0.97345, 0.977323, 0.886419, 0.748807, 0.537956, 0.354793, 0.385723,
                    0.455179, 0.502509, 0.494278, 0.435506, 0.232389, 0.024875, -0.08333,
                    -0.079388, -0.036809, 0.020917, 0.136073, 0.237731, 0.248111, 0.162532,
                    0.050711, -0.133621, -0.281899, -0.381938, -0.483689, -0.599691, -0.622934,
                    -0.653871, -0.569199, -0.578498, -0.55563, -0.612558, -0.583569, -0.600156,
                    -0.549305, -0.46177, -0.502418, -0.54031, -0.537399, -0.739172, -0.866472,
                    -0.851963, -0.722709, -0.613857, -0.659594, -0.63646, -0.576206, -0.660193,
                    -0.553372, -0.47417, -0.428221, -0.295799, -0.098056, 0.268985, 0.545568,
                    0.873181, 1.192175, 1.645915, -0.073155, -0.069106, -0.065013, -0.055945,
                    -0.043019, -0.022109, -0.003209, 0.007087, 0.015945, 0.047695, 0.104187,
                    0.108495, 0.080688, 0.074286, 0.057606, 0.04036, 0.012965, -0.033098,
                    -0.062171, -0.070989, -0.074547, -0.079698, -0.08737, -0.084605, -0.091628,
                    -0.097321, -0.1814, -0.185924, 0.308449, 1.522339, 1.807028, 0.828908,
                    0.491878, 0.197787, 0.030373, -0.101363, -0.144237, -0.158999, -0.173349,
                    -0.183231, -0.181351, -0.188862, -0.187618, -0.188087, -0.190381, -0.192972,
                    -0.190022, -0.19105, -0.18935, -0.190398, -0.190204, -0.190081, -0.183492,
                    -0.18041, -0.177889, -0.159299, -0.151534, -0.126511, -0.118172, -0.087708,
                    -0.060607, -0.042539, -0.007958, 0.047108, 0.069846, 0.117815, 0.154179,
                    0.184063, 0.200589, 0.206493, 0.202855, 0.192141, 0.187987, 0.17124,
                    0.125346, 0.101216, 0.056295, -0.051715, 0.089069, 0.207714, 0.207554,
                    0.158741, 0.186489, 0.143475, 0.080697, 0.133631, 0.145926, 0.169752,
                    0.215571, 0.323644, 0.573028, 0.779909, 0.913617, 1.006548, 1.039494,
                    0.957408, 0.823354, 0.617655, 0.442163, 0.470328, 0.546807, 0.599831,
                    0.675679, 0.62143, -0.07606, -1.497464, -1.890359, -0.908297, -0.528686,
                    -0.176869, 0.1057, 0.339093, 0.392347, 0.321531, 0.22406, 0.04961, -0.100547,
                    -0.193075, -0.296071, -0.411604, -0.432553, -0.460899, -0.379176, -0.387447,
                    -0.366281, -0.42216, -0.393364, -0.410075, -0.365813, -0.28136, -0.32453,
                    -0.381011, -0.385865, -0.612662, -0.7483, -0.764255, -0.662102, -0.571318,
                    -0.651636, -0.683568, -0.646052, -0.778008, -0.707551, -0.658234, -0.62881,
                    -0.502292, -0.300911, 0.076844, 0.357581, 0.701941, 1.066829, 1.544699,
                ],
                [
                    0.836211, 0.855158, 1.398548, 1.191093, 1.117379, -0.018947, 0.562337,
                    0.756825, 0.024117, 2.6, 0.815597, 0.605492,
                ],
                [-3.348514, -5.21203, -5.091994, 8.319548],
                [9e-06, 1e-06, 1e-06, 0.999989],
            ),
        ];

        for (i, (lbl, wave, tab, exp_logits, exp_probs)) in cases.iter().enumerate() {
            let logits = net.forward_logits(wave, tab, &mut sc);
            let probs = softmax4(logits);
            for j in 0..4 {
                assert!(
                    (logits[j] - exp_logits[j]).abs() < 1e-4,
                    "case {i} (label {lbl}) logit[{j}] mismatch: rust={} py={}",
                    logits[j],
                    exp_logits[j]
                );
                assert!(
                    (probs[j] - exp_probs[j]).abs() < 1e-4,
                    "case {i} (label {lbl}) prob[{j}] mismatch: rust={} py={}",
                    probs[j],
                    exp_probs[j]
                );
            }
        }
    }

    fn peaks_from_pos(idx: &[f64]) -> Peaks {
        Peaks {
            index: idx.iter().map(|&p| p.floor() as u32).collect(),
            frac: idx.iter().map(|&p| (p - p.floor()) as f32).collect(),
        }
    }

    #[test]
    fn clean_sinus_zero_ectopics() {
        let mut mv = Vec::with_capacity(40 * 100);
        let mut idx = Vec::new();
        let sinus = make_sinus_beat(1.4, 1.0, false);
        for b in 0..40usize {
            idx.push((b * 100 + 30) as f64);
            mv.extend_from_slice(&sinus);
        }
        let peaks = peaks_from_pos(&idx);
        let mut beats = build_beats(&RecordMeta::new("SYN_CLEAN"), &peaks);
        annotate_ectopy(&mv, 125, &mut beats);
        let pvc = beats
            .beats
            .iter()
            .filter(|b| b.ectopic_class == Some(EctopicClass::PvcLike))
            .count();
        let pac = beats
            .beats
            .iter()
            .filter(|b| b.ectopic_class == Some(EctopicClass::PacLike))
            .count();
        assert_eq!((pvc, pac), (0, 0), "干净窦律不得误报早搏: pvc={pvc} pac={pac}");
        assert!(beats.beats.iter().skip(1).take(38).all(|b| b.artifact_evaluated));
        assert!(beats.beats.iter().all(|b| !b.artifact_suspect));
    }

    #[test]
    fn pure_noise_zero_ectopics() {
        let mut mv = vec![0.0f32; 40 * 100];
        let mut state = 1234567u64;
        for s in &mut mv {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            let r = ((state >> 33) as f32) / (u32::MAX as f32) - 0.5;
            *s = r * 4.0;
        }
        let idx: Vec<f64> = (0..38).map(|b| (b * 100 + 30) as f64).collect();
        let peaks = peaks_from_pos(&idx);
        let mut beats = build_beats(&RecordMeta::new("SYN_NOISE"), &peaks);
        annotate_ectopy(&mv, 125, &mut beats);
        let ect = beats
            .beats
            .iter()
            .filter(|b| b.ectopic_class.is_some())
            .count();
        assert_eq!(ect, 0, "纯随机噪声不能报早搏: ect={ect}");
    }

    #[test]
    fn synthetic_pvc_and_pac_detected() {
        // Construct 45 beats:
        // - beat 15: PVC-like (premature 520 ms, compensatory pause 1080 ms, wide bizarre inverted T)
        // - beat 30: PAC-like (premature 560 ms, reset pause 960 ms, narrow sinus-like QRS)
        let sinus = make_sinus_beat(1.4, 1.0, false);
        let mut mv = Vec::new();
        let mut idx = Vec::new();
        let mut pos = 0usize;
        for b in 0..45usize {
            let len = if b == 14 {
                65 // next peak arrives 520 ms after beat 14 -> beat 15 is premature
            } else if b == 15 {
                135 // 1080 ms compensatory pause after beat 15
            } else if b == 29 {
                70 // 560 ms pre1 for beat 30
            } else if b == 30 {
                120 // 960 ms post1 for beat 30
            } else {
                100 // 800 ms
            };
            let pk = pos + 30;
            idx.push(pk as f64);
            let tmpl = if b == 15 {
                make_sinus_beat(1.6, 2.2, true)
            } else {
                sinus
            };
            for i in 0..len {
                let src = i.min(99);
                mv.push(tmpl[src]);
            }
            pos += len;
        }
        let peaks = peaks_from_pos(&idx);
        let mut beats = build_beats(&RecordMeta::new("SYN_ECTOPY"), &peaks);
        annotate_ectopy(&mv, 125, &mut beats);
        assert_eq!(
            beats.beats[15].ectopic_class,
            Some(EctopicClass::PvcLike),
            "expected PVC_like at beat 15, got {:?} (corr={:?}, qrs_w={:?}, art={})",
            beats.beats[15].ectopic_class,
            beats.beats[15].morph_corr,
            beats.beats[15].qrs_width_ms,
            beats.beats[15].artifact_suspect
        );
        // Beat 30 is PAC_like (premature narrow sinus-like)
        assert_eq!(
            beats.beats[30].ectopic_class,
            Some(EctopicClass::PacLike),
            "expected PAC_like at beat 30, got {:?} (corr={:?}, art={})",
            beats.beats[30].ectopic_class,
            beats.beats[30].morph_corr,
            beats.beats[30].artifact_suspect
        );
    }
}
