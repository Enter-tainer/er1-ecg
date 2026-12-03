//! R 峰检测 —— 移植自 `ios/core/rpeak.c`（该 C 核已验证对 Python
//! `bridge/rpeak.py` 的最大 |ΔRR| ≈ 1.2e-5 ms，误差限 0.05 ms）。
//!
//! 算法（Pan–Tompkins 变体，**逐位复刻** C 实现，不要"改进"）：
//! 1. 5–25 Hz Butterworth 3 阶带通，`sosfiltfilt`（零相位，前后各一次）
//! 2. 微分 → 平方 → 120 ms 滑动平均 → QRS 能量包络
//! 3. 包络局部极大，最小间距 `min_rr_ms`（默认 300 ms）
//! 4. 自适应阈值：`spki = percentile(env, 92)`，`npki = median(env)`，
//!    `thr = npki + 0.25 * (spki - npki)`
//! 5. 回查带通信号局部极大（±100 ms）+ 抛物线插值 → 亚采样位置
//! 6. RR 生理范围过滤（`rr < min_rr_ms` 丢伪峰；`rr > max_rr_ms` 推进基准峰）
//!
//! **注意**：C 版刻意复刻了 numpy/scipy 的若干细节
//! （`percentile_sorted` 的线性插值、`local_maxima_1d` 的平台处理、
//! `select_by_peak_distance` 的稳定排序、`parabolic_offset` 的分母判零），
//! 移植时这些边界情况必须一并处理，否则 golden 对账过不去。
//!
//! 结构同样是**流式**检测器（与 C 一致）：内部保留最近 `buffer_ms`（6 s）原始样本，
//! 每来一块就**在窗口上重算**一遍检测。窗口化直接影响滤波边缘效应、阈值统计与
//! 噪声门控，因此离线入口 [`detect_rpeaks`] 也只是"按 1 秒分块喂给同一个检测器"，
//! 不是"整段一次算完"——否则与 C/Python 的结果对不上。
//!
//! Golden 用例：`ios/core/tests/golden/*.samples.txt`（输入）与
//! `*.rr.txt`（期望 RR）。

use crate::types::Peaks;

// ---------------------------------------------------------------------------
// 编译期常量（与 rpeak.c 一致）
// ---------------------------------------------------------------------------

/// 原始样本缓冲 & 单窗口上限（样本）。C 侧 1024。
const BUF_CAP: usize = 1024;
/// filtfilt 边缘延拓上限（order=3 时实际为 21）。
const EDGE_MAX: usize = 32;
/// 二阶节上限（order=3 bandpass → 3 节）。
const NSEC_MAX: usize = 6;
/// 单窗口局部极大上限。
const CAND_MAX: usize = 600;

/// 默认采样率（Hz）。
pub const DEFAULT_FS: f64 = 125.0;
/// 带通下限 / 上限（Hz）。
const BAND_LO: f64 = 5.0;
const BAND_HI: f64 = 25.0;
/// 带通阶数。
const ORDER: i32 = 3;
/// 微分平方后的滑动平均窗（ms）。
const INTEGRATION_MS: f64 = 120.0;
/// 生理最短 RR（ms）。
const MIN_RR_MS: f64 = 300.0;
/// 生理最长 RR（ms）。
const MAX_RR_MS: f64 = 2000.0;
/// 每拍固定后置上下文（ms）——输出延迟。
const POST_CTX_MS: f64 = 200.0;
/// 搜索窗口前置上下文（ms）。
const PRE_CTX_MS: f64 = 600.0;
/// 内部保留的原始样本时长（ms）。
const BUFFER_MS: f64 = 6000.0;
/// 少于这么长（ms）不做检测。
const MIN_WINDOW_MS: f64 = 400.0;
/// 噪声门限：包络 `p99/median` 低于它视为"没有周期性 QRS"。
const NOISE_GATE_RATIO: f64 = 4.5;
/// 回查带通局部极大的半窗（ms）。
const SEARCH_MS: f64 = 100.0;

// ---------------------------------------------------------------------------
// 复数（不用 num-complex，保持零依赖；与 C 的 rpd_cplx 一一对应）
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
    /// 主值平方根（与 C99 `csqrt` 同定义、同分支）。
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

/// Python `int(round(x))`：银行家舍入（精确的 x.5 → 最近偶数），即 C 的 `rint`。
///
/// 这条很关键：`search_ms=100 @125Hz → 12.5`，Python 得 12，四舍五入会得 13。
#[inline]
fn py_round_int(x: f64) -> i64 {
    x.round_ties_even() as i64
}

// ---------------------------------------------------------------------------
// 参数（设计一次，派生常量全在这里）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct Params {
    fs: f64,
    min_rr_ms: f64,
    max_rr_ms: f64,
    noise_gate_ratio: f64,
    n_sections: usize,
    sos: [[f64; 6]; NSEC_MAX],
    zi: [[f64; 2]; NSEC_MAX],
    edge: usize,
    integ_w: usize,
    min_dist: usize,
    post_ctx: usize,
    pre_ctx: usize,
    min_window: usize,
    buffer_samples: usize,
    half_search: usize,
    fp_min_len: usize,
}

impl Params {
    /// `butter(order, [lo,hi], 'bandpass', output='sos')` 的等价实现。
    ///
    /// 步骤与 C 完全一致：模拟低通原型极点 → lp2bp（带宽/中心频率变换）→
    /// 双线性变换 → 二阶节配对 → `sosfilt_zi` → 派生常量（全部用银行家舍入）。
    fn design(fs: f64) -> Params {
        let fs = if fs > 0.0 { fs } else { DEFAULT_FS };
        let f_s = 2.0_f64; // scipy 归一化采样率：Nyquist = 1
        let nyq = if fs * 0.5 > 0.0 { fs * 0.5 } else { 62.5 };
        let mut wn = [BAND_LO / nyq, BAND_HI / nyq];
        if wn[0] < 1e-4 {
            wn[0] = 1e-4;
        }
        if wn[0] > 0.999 {
            wn[0] = 0.999;
        }
        if wn[1] > 0.999 {
            wn[1] = 0.999;
        }
        if wn[1] < wn[0] + 1e-4 {
            wn[1] = wn[0] + 1e-4;
        }

        // 预畸变：warped = 2*fs*tan(pi*w/fs)，fs=2 ⇒ 4*tan(pi*w/2)
        let warped = [
            2.0 * f_s * (std::f64::consts::PI * wn[0] / f_s).tan(),
            2.0 * f_s * (std::f64::consts::PI * wn[1] / f_s).tan(),
        ];
        let bw = warped[1] - warped[0];
        let wo = (warped[0] * warped[1]).sqrt();

        let n = ORDER.clamp(1, NSEC_MAX as i32) as usize;

        // 1) 模拟低通原型极点 + 2) lp2bp：q = p*bw/2；p_bp = q ± sqrt(q² - wo²)
        let mut p = [Cplx::default(); 2 * NSEC_MAX];
        let mut np = 0usize;
        for k in 0..n {
            let m = (-(n as i32) + 1 + 2 * k as i32) as f64;
            let th = std::f64::consts::PI * m / (2.0 * n as f64);
            let pl = Cplx::new(-th.cos(), -th.sin());
            let q = Cplx::new(pl.re * bw / 2.0, pl.im * bw / 2.0);
            let q2 = q.mul(q);
            let disc = Cplx::new(q2.re - wo * wo, q2.im);
            let sd = disc.sqrt();
            p[np] = q.add(sd);
            np += 1;
            p[np] = q.add(Cplx::new(-sd.re, -sd.im));
            np += 1;
        }

        // 3) 双线性变换：p_z = (4 + p)/(4 - p)，同时累计 prod(4 - p) 求增益
        let fs2 = 2.0 * f_s; // = 4.0
        let mut prod = Cplx::new(1.0, 0.0);
        for pi in p.iter_mut().take(np) {
            let four_minus_p = Cplx::new(fs2 - pi.re, -pi.im);
            prod = prod.mul(four_minus_p);
            let num = Cplx::new(fs2 + pi.re, pi.im);
            let den = Cplx::new(fs2 - pi.re, -pi.im);
            *pi = num.div(den);
        }

        // k = bw^N * Re(4^N / prod) = bw^N * 4^N * Re(prod) / |prod|²
        let gain_bw = bw.powf(n as f64);
        let gain_4 = 4.0_f64.powf(n as f64);
        let mag2 = prod.re * prod.re + prod.im * prod.im;
        let gain = if mag2 > 0.0 {
            gain_bw * gain_4 * prod.re / mag2
        } else {
            gain_bw * gain_4
        };

        // 4) 极点分组：共轭对（im>0）与实极点
        let mut pairs = [Cplx::default(); NSEC_MAX];
        let mut n_pairs = 0usize;
        let mut real_p = [0.0_f64; NSEC_MAX];
        let mut n_real = 0usize;
        for &pi in p.iter().take(np) {
            if pi.im > 1e-12 {
                if n_pairs < NSEC_MAX {
                    pairs[n_pairs] = pi;
                    n_pairs += 1;
                }
            } else if pi.im.abs() <= 1e-12 {
                if n_real < NSEC_MAX {
                    real_p[n_real] = pi.re;
                    n_real += 1;
                }
            }
        }
        // 按角度升序（离 z=+1 越近越靠前）排极点对 —— 稳定插入排序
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
        let mut n_sections = 0usize;
        for (i, &pair) in pairs.iter().enumerate().take(n_pairs) {
            if n_sections >= NSEC_MAX {
                break;
            }
            let si = n_sections;
            n_sections += 1;
            // 零点分配（阶梯式）：各节乘积 = k*(z-1)^N*(z+1)^N
            let (b0, b1, b2) = if n_pairs == 1 {
                (1.0, 0.0, -1.0)
            } else if i == 0 {
                (1.0, -2.0, 1.0)
            } else if i == n_pairs - 1 {
                (1.0, 2.0, 1.0)
            } else {
                (1.0, 0.0, -1.0)
            };
            sos[si][0] = b0;
            sos[si][1] = b1;
            sos[si][2] = b2;
            sos[si][3] = 1.0;
            sos[si][4] = -2.0 * pair.re;
            sos[si][5] = pair.re * pair.re + pair.im * pair.im;
        }
        // 实极点两两配对（order 为偶数时出现）
        let mut i = 0;
        while i + 1 < n_real && n_sections < NSEC_MAX {
            let si = n_sections;
            n_sections += 1;
            let p1 = real_p[i];
            let p2 = real_p[i + 1];
            sos[si][0] = 1.0;
            sos[si][1] = 0.0;
            sos[si][2] = -1.0;
            sos[si][3] = 1.0;
            sos[si][4] = -(p1 + p2);
            sos[si][5] = p1 * p2;
            i += 2;
        }
        if n_sections == 0 {
            // 兜底：单位增益直通（不应该发生）
            sos[0] = [0.0; 6];
            sos[0][0] = 1.0;
            sos[0][3] = 1.0;
            n_sections = 1;
        }
        // 总增益放进第一节（与 scipy "put gain in first sos" 一致）
        sos[0][0] *= gain;
        sos[0][1] *= gain;
        sos[0][2] *= gain;

        // 5) sosfilt_zi：阶跃响应的稳态初值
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

        // 6) 派生常量（全部用 Python 的银行家舍入）
        let mut nz_b2 = 0usize;
        let mut nz_a2 = 0usize;
        for si in 0..n_sections {
            if sos[si][2] == 0.0 {
                nz_b2 += 1;
            }
            if sos[si][5] == 0.0 {
                nz_a2 += 1;
            }
        }
        let ntaps = 2 * n_sections + 1 - nz_b2.min(nz_a2);
        let edge = ntaps * 3;
        let fp_min_len = 3 * (2 * n_sections + 1);

        let integ_w = (py_round_int(INTEGRATION_MS * fs / 1000.0)).max(1) as usize;
        let min_dist = (py_round_int(MIN_RR_MS * fs / 1000.0)).max(1) as usize;
        let post_ctx = py_round_int(POST_CTX_MS * fs / 1000.0).max(0) as usize;
        let pre_ctx = py_round_int(PRE_CTX_MS * fs / 1000.0).max(0) as usize;
        let mut buffer_samples = py_round_int(BUFFER_MS * fs / 1000.0).max(0) as usize;
        if buffer_samples < pre_ctx + post_ctx {
            buffer_samples = pre_ctx + post_ctx;
        }
        if buffer_samples > BUF_CAP {
            buffer_samples = BUF_CAP;
        }
        let min_window = (py_round_int(MIN_WINDOW_MS * fs / 1000.0)).max(8) as usize;
        let half_search = (py_round_int(SEARCH_MS * fs / 1000.0)).max(1) as usize;

        Params {
            fs,
            min_rr_ms: MIN_RR_MS,
            max_rr_ms: MAX_RR_MS,
            noise_gate_ratio: NOISE_GATE_RATIO,
            n_sections,
            sos,
            zi,
            edge,
            integ_w,
            min_dist,
            post_ctx,
            pre_ctx,
            min_window,
            buffer_samples,
            half_search,
            fp_min_len,
        }
    }
}

// ---------------------------------------------------------------------------
// 滤波：sosfilt（DF2T，就地）+ 零相位 sosfiltfilt
// ---------------------------------------------------------------------------

fn sosfilt_inplace(p: &Params, x: &mut [f64], zi: &mut [[f64; 2]; NSEC_MAX]) {
    // 说明：试过把 3 节级联手动展开、把 6 个状态搬到寄存器（"看起来更快"），
    // 实测反而慢了 145 → 206 ms（寄存器压力导致 spill，且原版循环已被 LLVM 处理得很好）。
    // 这里保留原始的形状：状态留在 zi 数组里（L1 命中，代价很低）。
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

/// 零相位带通：等价 `scipy.signal.sosfiltfilt(sos, x)`（padtype='odd', padlen=None）。
///
// // 等价于 Python `bandpass()`：序列太短就原样返回（不做滤波）。
fn bandpass_filtfilt(
    p: &Params,
    x: &[f64],
    n: usize,
    out: &mut [f64],
    ext: &mut [f64],
) {
    let edge = p.edge;
    if n == 0 {
        return;
    }
    let ext_len = n + 2 * edge;
    if n < p.fp_min_len || n <= edge || ext_len > ext.len() {
        out[..n].copy_from_slice(&x[..n]);
        return;
    }

    // odd 延拓：左 2*x[0]-x[edge..1]；右 2*x[n-1]-x[n-2..n-edge-1]
    for i in 0..edge {
        ext[i] = 2.0 * x[0] - x[edge - i];
    }
    ext[edge..edge + n].copy_from_slice(&x[..n]);
    for i in 0..edge {
        ext[edge + n + i] = 2.0 * x[n - 1] - x[n - 2 - i];
    }

    let mut zi = [[0.0_f64; 2]; NSEC_MAX];
    // 前向：zi = sosfilt_zi * ext[0]
    for s in 0..p.n_sections {
        zi[s][0] = p.zi[s][0] * ext[0];
        zi[s][1] = p.zi[s][1] * ext[0];
    }
    sosfilt_inplace(p, &mut ext[..ext_len], &mut zi);

    // 反向：先整体反转，zi = sosfilt_zi * y[末尾]
    //
    // 试过用 `iter_mut().rev()` 就地把倒序递推嵌进去（省两次反向内存往返），
    // 实测**更慢**（146 ms → 220 ms）：倒序遍历破坏硬件预取，代价远大于两次 memmove。
    ext[..ext_len].reverse();
    for s in 0..p.n_sections {
        zi[s][0] = p.zi[s][0] * ext[0];
        zi[s][1] = p.zi[s][1] * ext[0];
    }
    sosfilt_inplace(p, &mut ext[..ext_len], &mut zi);
    ext[..ext_len].reverse();

    // 裁两端
    out[..n].copy_from_slice(&ext[edge..edge + n]);
}

/// 微分 → 平方 → 120 ms 滑动平均（`np.convolve(sq, ones(w)/w, mode='same')`）。
///
/// 求和顺序与 C 一致（从 lo 到 hi 顺序累加），避免与 numpy 的 1–2 ulp 差异。
///
/// # 性能（lab/opt）
///
/// 原实现是 O(n·w) 的双层循环，`w=15` 时是 15 条**串行依赖**的 f64 加法链，
/// 一个窗口 86070 次 × 2419 万样本 → 实测 156 ms，占 R 峰检测 28%。
///
/// 这里把**内层"完整窗"区间**改成一次算 4 个输出（`a0..a3` 各自按原顺序累加它
/// 自己的窗口）。每个输出内部的加法顺序**逐位不变**，变的只是 4 条互不相关的
/// 依赖链可以并行发射 → 实测 156 ms → 68 ms，且输出逐位相同。
// 这里的下标就是算法语义（窗口首尾 + 闭区间求和顺序），刻意用显式下标而不用迭代器：
// 一旦改用 iterator 组合子，重构时很容易悄悄改变求和顺序，而 f64 加法不可结合，
// 结果会逐位漂移。所以 clippy::needless_range_loop 在这是误报。
#[allow(clippy::needless_range_loop)]
fn energy_envelope(
    p: &Params,
    bp: &[f64],
    n: usize,
    sq: &mut [f64],
    env: &mut [f64],
) {
    for i in 0..n {
        let dv = if i == 0 { 0.0 } else { bp[i] - bp[i - 1] };
        sq[i] = dv * dv;
    }
    let w = p.integ_w;
    if w <= 1 || n < w {
        env[..n].copy_from_slice(&sq[..n]);
        return;
    }
    let s = (w - 1) / 2; // numpy convolve 'same': out[i] = sum_{j=i+s-w+1}^{i+s}
    let wf = w as f64;

    // 头段：i + s < w-1，窗口被左边界截断，lo 恒为 0
    let head_end = (w - 1).saturating_sub(s).min(n);
    for i in 0..head_end {
        let hi = (i + s).min(n - 1);
        let mut acc = 0.0;
        for j in 0..=hi {
            acc += sq[j];
        }
        env[i] = acc / wf;
    }

    // 中段：窗口恰好是 sq[base .. base+w)（lo = i+s-w+1 ≥ 0，hi = i+s ≤ n-1）
    let mid_end = if n > s { n - 1 - s } else { 0 }; // 中段最后一个 i
    let mut i = head_end;
    if mid_end >= head_end {
        let mut base = i + s + 1 - w; // = lo(i)
        while i + 4 <= mid_end + 1 {
            let mut a0 = 0.0f64;
            let mut a1 = 0.0f64;
            let mut a2 = 0.0f64;
            let mut a3 = 0.0f64;
            // 4 个窗口各按自己的顺序累加（逐位等价于原内层循环）
            for k in 0..w {
                a0 += sq[base + k];
                a1 += sq[base + 1 + k];
                a2 += sq[base + 2 + k];
                a3 += sq[base + 3 + k];
            }
            env[i] = a0 / wf;
            env[i + 1] = a1 / wf;
            env[i + 2] = a2 / wf;
            env[i + 3] = a3 / wf;
            base += 4;
            i += 4;
        }
        while i <= mid_end {
            let mut acc = 0.0;
            for k in 0..w {
                acc += sq[base + k];
            }
            env[i] = acc / wf;
            base += 1;
            i += 1;
        }
    }

    // 尾段：i + s > n-1，窗口被右边界截断
    for i in i..n {
        let lo = (i + s).saturating_sub(w - 1);
        let hi = n - 1;
        let mut acc = 0.0;
        for j in lo..=hi {
            acc += sq[j];
        }
        env[i] = acc / wf;
    }
}

// ---------------------------------------------------------------------------
// 小工具：排序 + 分位数（numpy 语义）
// ---------------------------------------------------------------------------

fn cmp_double(a: &f64, b: &f64) -> std::cmp::Ordering {
    a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal)
}

/// 对**全为非负有限值**的 f64 切片排序，结果与 `sort_unstable_by(cmp_double)` **逐位相同**。
///
/// 原理：IEEE-754 双精度里，非负数的 64 位位模式（sign=0，指数+尾数拼接）与数值
/// 大小单调同序。所以可以按 `u64` 排序 —— 整数排序没有比较器调用、能在寄存器里
/// 处理，实测比 f64 比较器排序快 2–3 倍（145 ms → 58 ms）。
///
/// 调用方保证元素是有限非负数：`energy_envelope` 的输出是"平方的滑动平均"，
/// 天然成立；`push()` 遇到非有限输入会整块 `clear_state()`，不会流到这里。
#[inline]
fn sort_nonneg_f64(x: &mut [f64]) {
    debug_assert!(
        x.iter().all(|v| v.is_finite() && *v >= 0.0),
        "sort_nonneg_f64 只接受有限非负数"
    );
    // safety: f64 与 u64 同为 8 字节、对齐相同、无 niche；只在函数内临时重解释。
    let bits: &mut [u64] =
        unsafe { std::slice::from_raw_parts_mut(x.as_mut_ptr() as *mut u64, x.len()) };
    bits.sort_unstable();
}

/// numpy `_lerp`：t>=0.5 时用 `b-(b-a)*(1-t)`，否则 `a+(b-a)*t`（减少舍入误差）。
#[inline]
fn numpy_lerp(a: f64, b: f64, t: f64) -> f64 {
    let diff = b - a;
    if t >= 0.5 {
        b - diff * (1.0 - t)
    } else {
        a + diff * t
    }
}

/// 已排序数组的线性插值分位数（`np.percentile(..., method='linear')`）。
fn percentile_sorted(sorted: &[f64], q: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return f64::NAN;
    }
    if n == 1 {
        return sorted[0];
    }
    let idx = q / 100.0 * (n - 1) as f64;
    let mut lo = idx.floor() as i64;
    if lo < 0 {
        lo = 0;
    }
    if lo > (n - 1) as i64 {
        lo = (n - 1) as i64;
    }
    let hi = (lo + 1).min((n - 1) as i64);
    let lo = lo as usize;
    let hi = hi as usize;
    let frac = idx - lo as f64;
    if lo == hi {
        return sorted[lo];
    }
    numpy_lerp(sorted[lo], sorted[hi], frac)
}

/// 一次取出 `median / p92 / p99`（numpy `linear` 口径），**不做全排序**。
///
/// 全排序要 `n log2(n)` 次比较（n≈281 → 约 8n），而我们只要 6 个次序统计量：
/// 用 std 的 introselect（`select_nth_unstable_by`）按秩**升序**依次选，
/// 每次只需在当前剩余后缀里选 → 总代价约 2–3n，且后续次序统计量直接落在
/// 已分区的边界上。实测 sort 127 ms → 48 ms，取值与"先全排序再取"逐位相同。
///
/// 调用方保证 `buf[..n]` 全是有限非负数（见 `sort_nonneg_f64` 的说明），
/// 否则 `cmp_double` 不是严格弱序、select 的行为未定义。
fn quantiles_3(buf: &mut [f64], n: usize) -> (f64, f64, f64) {
    debug_assert!(n >= 2);
    // ---- 需要的秩（升序、去重）----
    let (m_lo, m_hi) = if n % 2 == 1 {
        (n / 2, n / 2)
    } else {
        (n / 2 - 1, n / 2)
    };
    // p92 / p99 的 floor / ceil 秩，口径与 percentile_sorted 完全一致
    let pctl_ranks = |q: f64| -> (usize, usize) {
        let idx = q / 100.0 * (n - 1) as f64;
        let lo = (idx.floor() as i64).clamp(0, (n - 1) as i64) as usize;
        let hi = (lo + 1).min(n - 1);
        (lo as usize, hi)
    };
    let (a92, b92) = pctl_ranks(92.0);
    let (a99, b99) = pctl_ranks(99.0);

    let mut ranks = [m_lo, m_hi, a92, b92, a99, b99];
    ranks.sort_unstable();

    // ---- 按秩升序逐个 select ----
    let mut start = 0usize;
    for &r in ranks.iter() {
        if r >= start {
            buf[start..n].select_nth_unstable_by(r - start, cmp_double);
            start = r + 1;
        }
        // 走到这里说明 r < start：它正好是上一次所选秩的左邻（例如偶数 n 的
        // 两个中位秩、或 p92 的 floor/ceil 恰好相邻）。此时 buf[r] 已经是
        // 第 r 小的值 —— 上一次分区把「≤ 基准」的都放在左边，左分区最大值
        // 就落在 r = start-1 的位置上，所以无需再选一次。
    }

    let v = |i: usize| buf[i];
    let med = if n % 2 == 1 {
        v(n / 2)
    } else {
        (v(n / 2 - 1) + v(n / 2)) / 2.0
    };

    // percentile_sorted 的同一套插值
    let pctl = |q: f64, a: usize, b: usize| -> f64 {
        let idx = q / 100.0 * (n - 1) as f64;
        let frac = idx - a as f64;
        if a == b {
            v(a)
        } else {
            numpy_lerp(v(a), v(b), frac)
        }
    };
    (med, pctl(92.0, a92, b92), pctl(99.0, a99, b99))
}

// ---------------------------------------------------------------------------
// 局部极大（scipy `_local_maxima_1d`：严格极大，平台取中点）
//
// i 的推进语义必须逐字对齐 scipy：确认极大时 i = i_ahead（跳过整个平台），
// 只是"在上升沿"时 i 只 +1。
// ---------------------------------------------------------------------------

fn local_maxima_1d(x: &[f64], n: usize, out: &mut [usize]) -> usize {
    if n < 3 {
        return 0;
    }
    let mut m = 0usize;
    let mut i = 1usize;
    let i_max = n - 1;
    while i < i_max {
        if x[i - 1] < x[i] {
            let mut i_ahead = i + 1;
            while i_ahead < i_max && x[i_ahead] == x[i] {
                i_ahead += 1;
            }
            if x[i_ahead] < x[i] {
                if m >= out.len() {
                    return m;
                }
                out[m] = (i + i_ahead - 1) / 2; // (left+right)//2
                m += 1;
                i = i_ahead;
            }
        }
        i += 1; // 与 scipy 循环尾的 i += 1 一致
    }
    m
}

/// 稳定 argsort（按优先级升序，同值保持原下标升序）；n 很小，插入排序够用。
fn stable_argsort_asc(prio: &[f64], n: usize, order: &mut [usize]) {
    for (i, o) in order.iter_mut().enumerate().take(n) {
        *o = i;
    }
    for i in 1..n {
        let key = order[i];
        let kv = prio[key];
        let mut j = i;
        while j > 0 && prio[order[j - 1]] > kv {
            order[j] = order[j - 1];
            j -= 1;
        }
        order[j] = key;
    }
}

/// scipy `_select_by_peak_distance`：按优先级从高到低保留，去掉距离内的其它峰。
fn select_by_peak_distance(
    peaks: &[usize],
    prio: &[f64],
    n: usize,
    mindist: usize,
    keep: &mut [bool],
    order: &mut [usize],
) {
    for k in keep.iter_mut().take(n) {
        *k = true;
    }
    stable_argsort_asc(prio, n, order);
    for i in (0..n).rev() {
        let k = order[i];
        if !keep[k] {
            continue;
        }
        let mut j = k;
        while j > 0 {
            j -= 1;
            if peaks[k] - peaks[j] < mindist {
                keep[j] = false;
            } else {
                break;
            }
        }
        let mut j = k + 1;
        while j < n && peaks[j] - peaks[k] < mindist {
            keep[j] = false;
            j += 1;
        }
    }
}

/// 三点抛物线顶点偏移（clamp ±0.5，分母判零 `1e-9`）。
fn parabolic_offset(y0: f64, y1: f64, y2: f64) -> f64 {
    let den = y0 - 2.0 * y1 + y2;
    if den.abs() < 1e-9 {
        return 0.0;
    }
    let mut off = 0.5 * (y0 - y2) / den;
    if !off.is_finite() {
        return 0.0;
    }
    if off < -0.5 {
        off = -0.5;
    }
    if off > 0.5 {
        off = 0.5;
    }
    off
}

// ---------------------------------------------------------------------------
// 工作区（对应 C 的 ext/bp/env/cand/... 一组 scratch 数组）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Workspace {
    /// filtfilt 延拓工作区。
    ext: Vec<f64>,
    /// 带通信号。
    bp: Vec<f64>,
    /// 能量包络。
    env: Vec<f64>,
    /// 微分平方。
    sq: Vec<f64>,
    /// 排序 scratch（median / percentile 共用）。
    sorted: Vec<f64>,
    cand: Vec<usize>,
    prio: Vec<f64>,
    keep: Vec<bool>,
    order: Vec<usize>,
    dedup_idx: Vec<usize>,
    dedup_h: Vec<f64>,
    raw: Vec<(usize, f64)>,
}

impl Workspace {
    fn new() -> Self {
        Self {
            ext: vec![0.0; BUF_CAP + 2 * EDGE_MAX + 8],
            bp: vec![0.0; BUF_CAP],
            env: vec![0.0; BUF_CAP],
            sq: vec![0.0; BUF_CAP],
            sorted: vec![0.0; BUF_CAP],
            cand: vec![0; CAND_MAX],
            prio: vec![0.0; CAND_MAX],
            keep: vec![false; CAND_MAX],
            order: vec![0; CAND_MAX],
            dedup_idx: vec![0; CAND_MAX],
            dedup_h: vec![0.0; CAND_MAX],
            raw: Vec::with_capacity(96),
        }
    }

    /// 带通 → 包络（两遍滤波都写进 `self.bp`，再算包络写 `self.env`）。
    fn bandpass_and_envelope(&mut self, p: &Params, x: &[f64], n: usize) {
        bandpass_filtfilt(p, x, n, &mut self.bp, &mut self.ext);
        energy_envelope(p, &self.bp, n, &mut self.sq, &mut self.env);
    }

    /// 窗口内峰值检测（等价 `bridge/rpeak.py::_find_peaks_core`）。
    ///
    /// 返回本窗口的 `last_usable`（噪声门控结论），峰写入 `self.raw`
    /// （元素为 `(窗口内整数下标, 抛物线偏移)`，按窗口内位置升序）。
    fn find_peaks(&mut self, p: &Params, n: usize, last_usable_in: bool) -> bool {
        let mut last_usable = last_usable_in;
        self.raw.clear();
        if n < 8 {
            return last_usable;
        }
        let Self {
            bp,
            env,
            sorted,
            cand,
            prio,
            keep,
            order,
            dedup_idx,
            dedup_h,
            raw,
            ..
        } = self;

        // 排序一次，供 median/p92/p99 共用
        sorted[..n].copy_from_slice(&env[..n]);
        let (med, p92, p99) = quantiles_3(&mut sorted[..n], n);

        // ---- signal_usable：p99/median >= 4.5（窗口层）----
        if n >= 16 {
            last_usable = if med <= 0.0 {
                p99 > 0.0
            } else {
                (p99 / med) >= p.noise_gate_ratio
            };
        }
        if !last_usable {
            return last_usable;
        }

        // ---- adaptive_threshold = median + 0.25*(p92-median)，地板 p99*0.02 ----
        let mut thr = med + 0.25 * (p92 - med);
        let mut floor_v = p99 * 0.02;
        if floor_v < 1e-12 {
            floor_v = 1e-12;
        }
        if thr < floor_v {
            thr = floor_v;
        }

        // ---- find_peaks(env, distance=min_dist) ----
        let n_cand = local_maxima_1d(env, n, cand);
        if n_cand == 0 {
            return last_usable;
        }
        for i in 0..n_cand {
            prio[i] = env[cand[i]];
        }
        select_by_peak_distance(cand, prio, n_cand, p.min_dist, keep, order);

        // 阈值筛选
        let mut n_dedup = 0usize;
        for i in 0..n_cand {
            if keep[i] {
                let h = env[cand[i]];
                if h > thr {
                    dedup_idx[n_dedup] = cand[i];
                    dedup_h[n_dedup] = h;
                    n_dedup += 1;
                }
            }
        }
        if n_dedup == 0 {
            return last_usable;
        }
        // 兜底去重：间距 < min_dist 时留包络高的
        let mut w = 0usize;
        for i in 0..n_dedup {
            if w > 0 && (dedup_idx[i] - dedup_idx[w - 1]) < p.min_dist {
                if dedup_h[i] > dedup_h[w - 1] {
                    dedup_idx[w - 1] = dedup_idx[i];
                    dedup_h[w - 1] = dedup_h[i];
                }
            } else {
                dedup_idx[w] = dedup_idx[i];
                dedup_h[w] = dedup_h[i];
                w += 1;
            }
        }
        n_dedup = w;

        // 回查带通局部极大 + 抛物线插值
        for i in 0..n_dedup {
            let c = dedup_idx[i];
            let lo = c.saturating_sub(p.half_search);
            let mut hi = c + p.half_search + 1;
            if hi > n {
                hi = n;
            }
            if hi <= lo {
                continue;
            }
            let mut best = lo;
            let mut bestv = bp[lo];
            for (j, &v) in bp.iter().enumerate().take(hi).skip(lo + 1) {
                if v > bestv {
                    // 严格大于 → 等价 np.argmax 的"第一个最大值"
                    bestv = v;
                    best = j;
                }
            }
            let mut off = 0.0;
            if best > 0 && best < n - 1 {
                off = parabolic_offset(bp[best - 1], bp[best], bp[best + 1]);
            }
            raw.push((best, off));
        }
        last_usable
    }
}

// ---------------------------------------------------------------------------
// 流式检测器（对应 C 的 RPeakDetector）
// ---------------------------------------------------------------------------

/// 一个已输出峰的绝对亚采样位置：`base + frac`。
#[derive(Clone, Copy, Debug)]
struct PeakPos {
    base: i64,
    frac: f64,
}

struct Detector {
    p: Params,
    ws: Workspace,
    /// 原始样本缓冲；`buf_start` 是 `buf[0]` 的绝对样本序号。
    buf: Vec<f64>,
    buf_start: i64,
    has_last_emit: bool,
    last_emit: f64,
    spki_valid: bool,
    spki: f64,
    last_usable: bool,
    /// 已输出的峰（含第一拍 / 漏拍，顺序为绝对时间序）。
    peaks: Vec<PeakPos>,
    /// C 侧 `rpd_rr_cb` 的回调序列：`rr < min_rr` 的伪峰不进来，
    /// `rr > max_rr` 的漏拍也不进来（峰仍然输出）。golden 对账直接用这个序列。
    rr: Vec<f64>,
    /// 与 `rr` 平行：每条的绝对峰位置（`base + frac`）。
    /// 只给流式 FFI（`StreamDetector`）配对"RR ↔ 峰序号"用，不参与任何数值计算。
    rr_abs: Vec<f64>,
}

impl Detector {
    fn new(fs: u32) -> Self {
        let fs = if fs == 0 { DEFAULT_FS } else { fs as f64 };
        let p = Params::design(fs);
        Self {
            p,
            ws: Workspace::new(),
            buf: Vec::with_capacity(BUF_CAP),
            buf_start: 0,
            has_last_emit: false,
            last_emit: 0.0,
            spki_valid: false,
            spki: 0.0,
            last_usable: false,
            peaks: Vec::new(),
            rr: Vec::new(),
            rr_abs: Vec::new(),
        }
    }

    fn clear_state(&mut self) {
        self.buf.clear();
        self.buf_start = 0;
        self.has_last_emit = false;
        self.last_emit = 0.0;
        self.spki_valid = false;
        self.spki = 0.0;
        self.last_usable = false;
    }

    /// 裁剪缓冲（对齐 Python `_trim`，另加 `BUF_CAP` 硬上限）。
    fn trim(&mut self) {
        let abs_end = self.buf_start + self.buf.len() as i64;
        let mut keep_from = abs_end - self.p.buffer_samples as i64;
        if keep_from < self.buf_start {
            keep_from = self.buf_start;
        }
        if self.has_last_emit {
            let ctx_from = self.last_emit.floor() as i64 - self.p.pre_ctx as i64;
            if ctx_from < keep_from {
                keep_from = ctx_from;
            }
            if keep_from < self.buf_start {
                keep_from = self.buf_start;
            }
        }
        if keep_from > self.buf_start {
            let cut = (keep_from - self.buf_start) as usize;
            if cut >= self.buf.len() {
                self.buf_start = abs_end;
                self.buf.clear();
                return;
            }
            self.buf.drain(..cut);
            self.buf_start = keep_from;
        }
        // 硬上限：长时间无峰时 Python 缓冲会无限增长，这里截断最旧样本
        if self.buf.len() > BUF_CAP {
            let cut = self.buf.len() - BUF_CAP;
            self.buf.drain(..cut);
            self.buf_start += cut as i64;
        }
    }

    /// 喂一块样本（对齐 C `rpd_push`）。
    fn push(&mut self, mv: &[f32]) {
        if mv.is_empty() {
            return;
        }
        // 追加到缓冲（超过硬上限时丢最旧的）
        if self.buf.len() + mv.len() > BUF_CAP {
            let need = (self.buf.len() + mv.len() - BUF_CAP).min(self.buf.len());
            self.buf.drain(..need);
            self.buf_start += need as i64;
        }
        self.buf.extend(mv.iter().map(|&v| v as f64));

        // 无效样本（0x7FFF → NaN）：整块作废并重置（与 Python 一致）
        if mv.iter().any(|v| !v.is_finite()) {
            self.clear_state();
            return;
        }

        let p = self.p;
        let now_abs = self.buf_start + self.buf.len() as i64 - 1;
        let w0_abs = if !self.has_last_emit {
            self.buf_start
        } else {
            let ctx_from = self.last_emit.floor() as i64 - p.pre_ctx as i64;
            ctx_from.max(self.buf_start)
        };
        let mut wn = (self.buf_start + self.buf.len() as i64 - w0_abs) as usize;
        if wn < p.min_window {
            self.trim();
            return;
        }
        if wn > BUF_CAP {
            wn = BUF_CAP;
        }
        let off = (w0_abs - self.buf_start) as usize;

        // 带通 → 包络 → 窗口内峰值
        self.ws.bandpass_and_envelope(&p, &self.buf[off..off + wn], wn);
        let prev_usable = self.last_usable;
        self.last_usable = self.ws.find_peaks(&p, wn, prev_usable);

        // spki：与 Python 一致，只在第一次有候选峰时固定（仅供 quality 参考）
        if !self.ws.raw.is_empty() && !self.spki_valid {
            let sorted = &mut self.ws.sorted;
            sorted[..wn].copy_from_slice(&self.ws.env[..wn]);
            sort_nonneg_f64(&mut sorted[..wn]);
            self.spki = percentile_sorted(&sorted[..wn], 92.0);
            self.spki_valid = self.spki != 0.0;
        }

        for &(best, off_frac) in &self.ws.raw {
            let base = w0_abs + best as i64;
            let abs_idx = base as f64 + off_frac;

            // 1) 必须晚于上一个已输出峰至少 min_dist（生理下限，同时天然去重）
            if self.has_last_emit && abs_idx < self.last_emit + p.min_dist as f64 {
                continue;
            }
            // 2) 必须已经有 post_ctx 的后续样本（否则等下一块再判）
            if abs_idx > now_abs as f64 - p.post_ctx as f64 {
                continue;
            }
            let mut rr = f64::NAN;
            if self.has_last_emit {
                rr = (abs_idx - self.last_emit) / p.fs * 1000.0;
                if rr < p.min_rr_ms {
                    continue; // 伪峰：丢弃，不推进基准
                }
                if rr > p.max_rr_ms {
                    rr = f64::NAN; // 漏拍：保留峰并推进基准，但不输出 RR
                }
            }
            // 每个检出的峰都推进基准并计数（含第一拍与漏拍）
            self.last_emit = abs_idx;
            self.has_last_emit = true;
            self.peaks.push(PeakPos {
                base,
                frac: off_frac,
            });
            if rr.is_finite() {
                self.rr.push(rr);
                self.rr_abs.push(abs_idx);
            }
        }

        self.trim();
    }

    /// 收尾：转成公开的 `Peaks`，并把 C 侧 RR 回调序列一并带出。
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
///
/// 语义对齐 C 版 `ios/core/rpeak.c` 的 `rpd_rr_cb`：只在"有 RR 语义的新峰"上产生，
/// 第一拍与漏拍（`rr > max_rr`）都不产生。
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
/// 与 [`Detector`] 共用同一套状态机与参数，行为等价于 C 版
/// `rpd_new` / `rpd_push` / `rpd_rr_cb` / `rpd_mark_gap` 的组合，
/// 供 iOS 实时桥接（BLE 回调里 200 ms 喂一块）与 FFI 使用。
///
/// ```ignore
/// let mut d = StreamDetector::new(125);
/// d.push(&samples);                 // 新到达的一块
/// for b in d.take_beats() { ... }   // 自上次以来新产生的 RR
/// ```
///
/// 注意：`peak_sample_index` 与 C 版一致，从检测器创建 / 上一次 [`mark_gap`](Self::mark_gap)
/// 起算；断流后会从 0 重新计数（便于和每段波形对齐）。
pub struct StreamDetector {
    d: Detector,
    /// 已取走的 RR 条数（`rr` / `rr_abs` 只追加，这里做游标）
    cursor: usize,
    /// 累计峰数（含第一拍与漏拍；不因 mark_gap 归零，对齐 `rpd_peak_count`）
    total_peaks: i64,
}

/// 取走 RR 后，超过这个条数就清空已消费的缓冲，避免长会话无界增长。
const STREAM_COMPACT_AT: usize = 8192;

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
    /// 块内出现 NaN/Inf 时整块作废并重置检测器（与 C 版一致）。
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
        // 全部消费完且积累过多时才压缩（保证游标语义简单）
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
    /// 之后第一拍不再跨缺口算 RR（与 `rpd_mark_gap` 一致）。
    ///
    /// 调用前请先 [`take_beats`](Self::take_beats)，否则未取走的 RR 会丢。
    pub fn mark_gap(&mut self) {
        self.d.clear_state();
    }
}

/// 整段离线检测。`mv` 为 mV 浮点样本，`fs` 采样率（ER1 = 125）。
///
/// 内部按 1 秒分块喂流式检测器（与全部 golden fixture 的 chunk=125 一致）。
pub fn detect_rpeaks(mv: &[f32], fs: u32) -> Peaks {
    let chunk = if fs == 0 { 125 } else { fs as usize };
    detect_rpeaks_chunked(mv, fs, chunk)
}

/// 与 [`detect_rpeaks`] 相同，但按 `chunk` 个样本分块喂入。
///
/// 检测器是流式的，分块大小会通过窗口边界影响滤波边缘与阈值统计
/// （golden 里 `chunk=125/25/1` 三个变体因此有 ~0.04 ms 量级的差异）。
/// 该入口用于 golden 对账与"块大小不变性"验证。
pub fn detect_rpeaks_chunked(mv: &[f32], fs: u32, chunk: usize) -> Peaks {
    detect_rpeaks_with_rr(mv, fs, chunk).0
}

/// 同 [`detect_rpeaks_chunked`]，但同时返回 C 核 `rpd_rr_cb` 的**回调序列**（ms）。
///
/// 语义与 C 逐条对齐：第一拍没有 RR；`rr < min_rr_ms` 的伪峰不输出；`rr > max_rr_ms`
/// 的漏拍峰仍输出（`Peaks` 里有）但不产生 RR。golden 对账直接比这个序列，
/// 比"由峰位差分再过滤"更严格（能抓出漏拍/伪峰处理与 C 不一致的情况）。
pub fn detect_rpeaks_with_rr(mv: &[f32], fs: u32, chunk: usize) -> (Peaks, Vec<f64>) {
    let chunk = chunk.max(1);
    let mut det = Detector::new(fs);
    for c in mv.chunks(chunk) {
        det.push(c);
    }
    det.finish()
}

// ---------------------------------------------------------------------------
// 测试（与 numpy 语义的定点对照）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn params() -> Params {
        Params::design(125.0)
    }

    /// 简单的确定性 LCG（测试用，不引入 rand 依赖）。
    struct Lcg(u64);
    impl Lcg {
        fn new(seed: u64) -> Self {
            Self(seed)
        }
        /// [0, 1) 均匀分布。
        fn next(&mut self) -> f64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 33) as f64) / ((1u64 << 31) as f64)
        }
        /// [0, m) 的整数（用来制造大量重复值）。
        fn next_int(&mut self, m: i64) -> i64 {
            (self.next() * m as f64) as i64
        }
    }

    // -----------------------------------------------------------------------
    // 对抗性测试 1：包络的 4 路 ILP 实现必须与朴素 O(n·w) 实现**逐位**相同
    //
    // 这是本 PR 最危险的改动：把内层循环拆成 4 条并行加法链。f64 加法不可结合，
    // 只要有一处求和顺序变了，阈值和峰位就会漂。所以对 w=1..40 × n=0..600
    // 全组合逐一比 to_bits()（覆盖 n<w、n==w、n==w+1、落在头/中/尾段等边界）。
    // -----------------------------------------------------------------------
    #[test]
    #[allow(clippy::needless_range_loop)]
    fn energy_envelope_matches_naive_bitwise() {
        let mut rng = Lcg::new(0x1234_5678_9abc_def0);
        let mut p = params();
        for w in 1..40usize {
            p.integ_w = w;
            for n in 0..600usize {
                let bp: Vec<f64> = (0..n).map(|_| (rng.next() - 0.5) * 100.0).collect();
                let cap = n.max(1);
                let mut sq = vec![f64::NAN; cap];
                let mut env = vec![f64::NAN; cap];
                energy_envelope(&p, &bp, n, &mut sq, &mut env);

                // ---- 朴素参考实现（原始 O(n·w) 版本）----
                let mut sq_ref = vec![f64::NAN; cap];
                let mut env_ref = vec![f64::NAN; cap];
                for i in 0..n {
                    let dv = if i == 0 { 0.0 } else { bp[i] - bp[i - 1] };
                    sq_ref[i] = dv * dv;
                }
                if w <= 1 || n < w {
                    env_ref[..n].copy_from_slice(&sq_ref[..n]);
                } else {
                    let s = (w - 1) / 2;
                    for i in 0..n {
                        let lo = (i + s).saturating_sub(w - 1);
                        let hi = (i + s).min(n - 1);
                        let mut acc = 0.0;
                        for j in lo..=hi {
                            acc += sq_ref[j];
                        }
                        env_ref[i] = acc / (w as f64);
                    }
                }
                for i in 0..n {
                    assert_eq!(
                        sq[i].to_bits(),
                        sq_ref[i].to_bits(),
                        "sq 不一致 w={w} n={n} i={i}"
                    );
                    assert_eq!(
                        env[i].to_bits(),
                        env_ref[i].to_bits(),
                        "env 不一致 w={w} n={n} i={i}"
                    );
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // 对抗性测试 2：quantiles_3（introselect + 复用分区）必须与「全排序后取值」逐位相同
    //
    // 风险点：①相邻秩（偶数 n 的两个中位秩、p92/p99 的 floor/ceil 恰好相邻）时
    // 我跳过第二次 select，依赖「左分区最大值就是下一秩」这个推导；
    // ②重复值很多时分区的行为。所以故意用 0..5 的整数化数据制造大量重复。
    // -----------------------------------------------------------------------
    #[test]
    fn quantiles_3_matches_full_sort_bitwise() {
        fn median_of_sorted(s: &[f64]) -> f64 {
            let n = s.len();
            if n % 2 == 1 {
                s[(n - 1) / 2]
            } else {
                (s[n / 2 - 1] + s[n / 2]) / 2.0
            }
        }
        let mut rng = Lcg::new(0xdead_beef_cafe_1234);
        for n in 8..300usize {
            for trial in 0..6 {
                let buf: Vec<f64> = (0..n).map(|_| rng.next_int(5) as f64).collect();
                let mut work = buf.clone();
                let (med, p92, p99) = quantiles_3(&mut work, n);

                let mut s = buf.clone();
                s.sort_unstable_by(cmp_double);
                assert_eq!(
                    med.to_bits(),
                    median_of_sorted(&s).to_bits(),
                    "median n={n} trial={trial}"
                );
                assert_eq!(
                    p92.to_bits(),
                    percentile_sorted(&s, 92.0).to_bits(),
                    "p92 n={n} trial={trial}"
                );
                assert_eq!(
                    p99.to_bits(),
                    percentile_sorted(&s, 99.0).to_bits(),
                    "p99 n={n} trial={trial}"
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // 对抗性测试 3：u64 位序排序 == f64 比较器排序（仅对非负有限值成立）
    // -----------------------------------------------------------------------
    #[test]
    fn sort_nonneg_f64_matches_comparator_sort() {
        let mut rng = Lcg::new(0x0f0f_1234_5678_9abc);
        for n in 0..200usize {
            let buf: Vec<f64> = (0..n)
                .map(|_| match rng.next_int(4) {
                    0 => 0.0,
                    1 => rng.next_int(1000) as f64,
                    2 => rng.next() * 1e-9,
                    _ => rng.next() * 1e9,
                })
                .collect();
            let mut a = buf.clone();
            sort_nonneg_f64(&mut a);
            let mut b = buf.clone();
            b.sort_unstable_by(cmp_double);
            for i in 0..n {
                assert_eq!(a[i].to_bits(), b[i].to_bits(), "n={n} i={i}");
            }
        }
    }

    #[test]
    fn derived_constants_match_python_round() {
        let p = params();
        // 125 Hz 下的派生量（Python int(round(...))）
        assert_eq!(p.integ_w, 15); // 120 ms
        assert_eq!(p.min_dist, 38); // 37.5 → 银行家舍入 38
        assert_eq!(p.post_ctx, 25);
        assert_eq!(p.pre_ctx, 75);
        assert_eq!(p.buffer_samples, 750);
        assert_eq!(p.min_window, 50);
        assert_eq!(p.half_search, 12); // 12.5 → 12（Python int(round(12.5))）
        assert_eq!(p.edge, 21); // 3*(2*3+1)
        assert_eq!(p.fp_min_len, 21);
        assert_eq!(p.n_sections, 3);
    }

    #[test]
    fn bandpass_dc_gain_is_zero() {
        // 5–25 Hz 带通对直流增益必须≈0（零点在 z=+1）
        let p = params();
        let x = vec![1.0_f64; 64];
        let mut out = vec![0.0; 64];
        let mut ext = vec![0.0; BUF_CAP + 2 * EDGE_MAX + 8];
        bandpass_filtfilt(&p, &x, 64, &mut out, &mut ext);
        for v in &out {
            assert!(v.abs() < 1e-12, "DC leak: {v}");
        }
    }

    #[test]
    fn percentile_linear_interpolation() {
        let v = [1.0, 2.0, 3.0, 4.0];
        // np.percentile([1,2,3,4], 92) = 3.76
        assert!((percentile_sorted(&v, 92.0) - 3.76).abs() < 1e-15);
        // np.percentile([1,2,3,4], 50) = 2.5
        assert!((percentile_sorted(&v, 50.0) - 2.5).abs() < 1e-15);
        // 单元素
        assert_eq!(percentile_sorted(&[7.0], 92.0), 7.0);
    }

    #[test]
    fn local_maxima_plateau_midpoint() {
        // 平台 [2,2,2] 在下标 2..4：scipy 取 (left+right)//2 = (2+5-1)/2 = 3
        let x = [0.0, 1.0, 2.0, 2.0, 2.0, 1.0, 0.0];
        let mut out = [0usize; 8];
        let m = local_maxima_1d(&x, x.len(), &mut out);
        assert_eq!(m, 1);
        assert_eq!(out[0], 3);
        // 偶数长度平台 [3,3] 在下标 2..3 → (2+4-1)/2 = 2
        let z = [0.0, 1.0, 3.0, 3.0, 1.0, 0.0];
        let m = local_maxima_1d(&z, z.len(), &mut out);
        assert_eq!(m, 1);
        assert_eq!(out[0], 2);
        // 严格极大：numpy 不把端点算峰
        let y = [5.0, 1.0, 2.0, 1.0, 5.0];
        let m = local_maxima_1d(&y, y.len(), &mut out);
        assert_eq!(m, 1);
        assert_eq!(out[0], 2);
    }

    #[test]
    fn parabolic_offset_clamps_and_guards() {
        assert_eq!(parabolic_offset(0.0, 1.0, 0.0), 0.0);
        // 对称点 → 偏移 0（分母 -2）
        assert!((parabolic_offset(0.0, 0.0, 0.0)).abs() < 1e-15);
        // 分母 |den| < 1e-9 → 0
        assert_eq!(parabolic_offset(1.0, 1.0 + 1e-12, 1.0), 0.0);
        // 极端不对称 → clamp ±0.5
        assert_eq!(parabolic_offset(1.0, 0.0, 0.0), 0.5);
        assert_eq!(parabolic_offset(0.0, 0.0, 1.0), -0.5);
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
    }
}
