//! # ecg-ffi —— Rust 心电核的 C ABI 边界
//!
//! 目的：让 iOS（Objective-C / Swift）直接调用 `ecg-core` 的**流式** R 峰检测，
//! 替掉 `ios/core/rpeak.c`，从此算法只有一份实现（Rust）。
//!
//! ## 为什么是 staticlib 且不带 parquet
//! `ecg-core` 默认 feature 会拉 `parquet`（→ zstd，C 代码）。iOS 侧只需要
//! "喂样本、取逐拍 RR"，所以这里 `default-features = false`，
//! 交叉编译就只剩纯 Rust，`cargo build --target aarch64-apple-ios` 无需 C 工具链。
//!
//! ## 线程模型
//! 所有 `ecg_stream_*` 都不是线程安全的；BLE 回调本就串行，
//! 调用方保证同一时刻只从一个线程使用同一个句柄即可。
//!
//! ## 错误约定
//! 返回 `i32` 的函数：`>= 0` 正常（含义见各函数），`< 0` 出错。
//! 返回 `f64` 的"可能不可用"指标统一用 **NaN** 表示不可用（不是 0）。
//!
//! ## 与 C 版语义等价
//! C 的 `rpd_push` + `rpd_rr_cb` 回调 ≈ 这里的 [`ecg_stream_push`] + [`ecg_stream_take_beats`]；
//! `rpd_mark_gap` ≈ [`ecg_stream_mark_gap`]；`rpd_signal_usable` ≈ [`ecg_stream_signal_usable`]；
//! `rpd_peak_count` ≈ [`ecg_stream_peak_count`]。

use std::collections::VecDeque;
use std::ffi::{c_char, c_void};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::slice;

use ecg_core::StreamDetector;

/// 公式/编码版本号（跟着 `ecg-core::METRICS_VERSION` 走）
pub const ECG_FFI_VERSION: &str = "rus1.0";

/// 逐拍结果。C/ObjC 侧按同样布局声明（f64, i64, f64, f32 + 4 字节对齐填充）。
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct EcgBeat {
    /// 与上一拍的 RR 间期（毫秒）
    pub rr_ms: f64,
    /// 本拍绝对样本序号（四舍五入）
    pub peak_sample_index: i64,
    /// 瞬时心率 = 60000 / rr_ms
    pub hr_bpm: f64,
    /// 亚采样小数部分
    pub peak_frac: f32,
    /// 对齐填充，调用方忽略
    pub _reserved: u32,
}

impl From<ecg_core::StreamBeat> for EcgBeat {
    fn from(b: ecg_core::StreamBeat) -> Self {
        Self {
            rr_ms: b.rr_ms,
            peak_sample_index: b.peak_sample_index,
            hr_bpm: b.hr_bpm,
            peak_frac: b.peak_frac,
            _reserved: 0,
        }
    }
}

/// HRV 时域指标。不可用的字段是 **NaN**。
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct EcgTimeDomain {
    pub mean_rr_ms: f64,
    pub sdnn_ms: f64,
    pub rmssd_ms: f64,
    /// 百分比（0–100）
    pub pnn50: f64,
    pub mean_hr_bpm: f64,
    pub min_hr_bpm: f64,
    pub max_hr_bpm: f64,
    /// 参与计算的 NN 条数
    pub n_nn: u32,
    pub _reserved: u32,
}

/// 内部句柄：检测器 + 待取队列（避免每次调用都分配 Vec 给调用方）
struct FfiStream {
    det: StreamDetector,
    pending: VecDeque<EcgBeat>,
}

#[inline]
fn as_stream<'a>(p: *mut c_void) -> Option<&'a mut FfiStream> {
    if p.is_null() {
        None
    } else {
        Some(unsafe { &mut *(p as *mut FfiStream) })
    }
}

/// 版本串（静态，不需要释放）
#[no_mangle]
pub extern "C" fn ecg_version() -> *const c_char {
    // 编译期就带 NUL，直接转指针
    concat!("rus1.0", "\0").as_ptr() as *const c_char
}

/// 创建流式检测器。`sample_rate` 传 0 = 默认 125 Hz。失败返回 NULL。
#[no_mangle]
pub extern "C" fn ecg_stream_new(sample_rate: u32) -> *mut c_void {
    let s = FfiStream {
        det: StreamDetector::new(sample_rate),
        pending: VecDeque::new(),
    };
    Box::into_raw(Box::new(s)) as *mut c_void
}

/// 释放检测器（NULL 安全）。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_free(p: *mut c_void) {
    if !p.is_null() {
        drop(Box::from_raw(p as *mut FfiStream));
    }
}

/// 喂一块样本（mV 或 ADC 原始值均可，算法对幅度尺度不敏感）。
///
/// 返回 `0` 成功；`-1` 句柄为空；`-2` 指针/长度非法；`-3` Rust 侧 panic（已捕获）。
///
/// 注意：块内含 NaN/Inf 时整块作废并重置检测器（与 C 版一致）。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_push(p: *mut c_void, mv: *const f32, n: usize) -> i32 {
    let Some(s) = as_stream(p) else { return -1 };
    if n == 0 {
        return 0;
    }
    if mv.is_null() {
        return -2;
    }
    let buf = slice::from_raw_parts(mv, n);
    match catch_unwind(AssertUnwindSafe(|| s.det.push(buf))) {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

/// 取走自上次调用以来新产生的 RR，写入 `out`（最多 `cap` 条）。
///
/// 返回写入条数（>=0）；`-1` 句柄为空；`-2` out 为空但 cap>0；`-3` panic。
/// 若一次没取完（返回 == cap），调用方可以再调一次接着取。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_take_beats(p: *mut c_void, out: *mut EcgBeat, cap: usize) -> i32 {
    let Some(s) = as_stream(p) else { return -1 };
    if cap == 0 {
        return 0;
    }
    if out.is_null() {
        return -2;
    }
    let dst = slice::from_raw_parts_mut(out, cap);
    match catch_unwind(AssertUnwindSafe(|| {
        let mut written = 0usize;
        while written < cap {
            if s.pending.is_empty() {
                let fresh = s.det.take_beats();
                if fresh.is_empty() {
                    break;
                }
                s.pending.extend(fresh.into_iter().map(EcgBeat::from));
            }
            while written < cap {
                match s.pending.pop_front() {
                    Some(b) => {
                        dst[written] = b;
                        written += 1;
                    }
                    None => break,
                }
            }
        }
        written
    })) {
        Ok(n) => n as i32,
        Err(_) => -3,
    }
}

/// 上一次检测窗口的噪声门控：`1` 有可用周期性 QRS，`0` 纯噪声/无信号，`-1` 句柄为空。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_signal_usable(p: *mut c_void) -> i32 {
    match as_stream(p) {
        Some(s) => i32::from(s.det.signal_usable()),
        None => -1,
    }
}

/// 累计检出峰数（含第一拍与漏拍）。`-1` 表示句柄为空。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_peak_count(p: *mut c_void) -> i64 {
    match as_stream(p) {
        Some(s) => s.det.peak_count(),
        None => -1,
    }
}

/// 标记数据不连续（断线重连）：清空波形状态，之后第一拍不再跨缺口算 RR。
/// 调用前应先 `ecg_stream_take_beats` 把已有 RR 取走。
#[no_mangle]
pub unsafe extern "C" fn ecg_stream_mark_gap(p: *mut c_void) {
    if let Some(s) = as_stream(p) {
        s.det.mark_gap();
    }
}

/// HRV 时域指标（`nn` 需已按 NN 过滤；单位毫秒）。
///
/// 返回 `0` 成功；`-1` 参数非法；`-2` panic。
/// 不可用字段写 NaN（例如 NN 不足 2 条时全部是 NaN）。
#[no_mangle]
pub unsafe extern "C" fn ecg_time_domain(nn: *const f64, n: usize, out: *mut EcgTimeDomain) -> i32 {
    if out.is_null() || (n > 0 && nn.is_null()) {
        return -1;
    }
    let tmp: Vec<f64> = if n == 0 {
        Vec::new()
    } else {
        slice::from_raw_parts(nn, n).to_vec()
    };
    let r = catch_unwind(AssertUnwindSafe(|| ecg_core::metrics::time_domain(&tmp)));
    match r {
        Ok(td) => {
            let n_nn = tmp.iter().filter(|v| v.is_finite()).count();
            *out = td_to_ffi(td, n_nn);
            0
        }
        Err(_) => -2,
    }
}

/// `ecg_core::metrics::TimeDomain` → C 结构体（不可用字段写 NaN）。
#[inline]
fn td_to_ffi(td: ecg_core::metrics::TimeDomain, n_nn: usize) -> EcgTimeDomain {
    let f = |o: Option<f64>| o.unwrap_or(f64::NAN);
    EcgTimeDomain {
        mean_rr_ms: f(td.mean_rr),
        sdnn_ms: f(td.sdnn),
        rmssd_ms: f(td.rmssd),
        pnn50: f(td.pnn50),
        mean_hr_bpm: f(td.mean_hr),
        min_hr_bpm: f(td.min_hr),
        max_hr_bpm: f(td.max_hr),
        n_nn: n_nn as u32,
        _reserved: 0,
    }
}

/// **带 NN 门控**的时域指标：直接喂检测器原样输出的 RR，过滤由本函数负责。
///
/// 返回 `1` = 窗口可用（`out` 已填）；`0` = 被门控拒绝（`out` 全写 0）；
/// `-1` 参数非法；`-2` panic。
///
/// 与 [`ecg_time_domain`] 的唯一区别是「谁负责筛 NN」。实时路径（iOS）拿不到离线
/// 管线那套 `is_nn` 标记，曾经因此把跨缺口合并的 50 s 间期直接算进 SDNN；把过滤
/// 放进核里，各宿主就不必各写一份、各错一处。
#[no_mangle]
pub unsafe extern "C" fn ecg_time_domain_gated(
    rr_ms: *const f64,
    n: usize,
    out: *mut EcgTimeDomain,
) -> i32 {
    if out.is_null() || (n > 0 && rr_ms.is_null()) {
        return -1;
    }
    *out = EcgTimeDomain {
        mean_rr_ms: 0.0,
        sdnn_ms: 0.0,
        rmssd_ms: 0.0,
        pnn50: 0.0,
        mean_hr_bpm: 0.0,
        min_hr_bpm: 0.0,
        max_hr_bpm: 0.0,
        n_nn: 0,
        _reserved: 0,
    };
    let rr: Vec<f64> = if n == 0 {
        Vec::new()
    } else {
        slice::from_raw_parts(rr_ms, n).to_vec()
    };
    let r = catch_unwind(AssertUnwindSafe(|| {
        let w = ecg_core::nn::filter_nn(&rr);
        if w.usable() {
            Some((w.time_domain(), w.n_nn))
        } else {
            None
        }
    }));
    match r {
        Ok(Some((td, n_nn))) => {
            *out = td_to_ffi(td, n_nn);
            1
        }
        Ok(None) => 0,
        Err(_) => -2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一段确定性的"类 ECG"信号：周期性窄脉冲 + 基线漂移 + 高频噪声。
    /// 不追求生理真实，只要求同一份输入下"流式"与"批处理"结果完全一致。
    fn synth(n: usize, fs: u32) -> Vec<f32> {
        let fs = fs as f64;
        let period = (fs * 60.0 / 72.0) as usize; // 72 bpm
        (0..n)
            .map(|i| {
                let phase = (i % period) as f64 / period as f64;
                let mut v = 0.0f64;
                // QRS 样窄峰（两次谐波叠加，宽度约 60 ms）
                for k in 1..=3 {
                    let w = (k as f64 * 0.06).min(0.5);
                    let d = (phase - 0.5).abs();
                    if d < w {
                        v += (0.09 - d) / 0.09 * (k as f64 * 0.4);
                    }
                }
                // 基线漂移 + 噪声
                v += 0.02 * (i as f64 / fs * 0.3).sin();
                v += 0.004 * ((i * 7919 % 101) as f64 / 101.0 - 0.5);
                v * 20.0
            })
            .map(|v: f64| v as f32)
            .collect()
    }

    #[test]
    fn ffi_stream_matches_batch() {
        let fs = 125u32;
        let sig = synth(125 * 30, fs); // 30 秒
        let chunk = 25usize; // 200 ms，和 BLE 一块一致

        // 批处理参考：ecg-core 自己的分块入口
        let (_, batch_rr) = ecg_core::rpeak::detect_rpeaks_with_rr(&sig, fs, chunk);

        // 流式：走完整 FFI
        unsafe {
            let h = ecg_stream_new(fs);
            assert!(!h.is_null());
            let mut got: Vec<f64> = Vec::new();
            let mut out = vec![EcgBeat { rr_ms: 0.0, peak_sample_index: 0, hr_bpm: 0.0, peak_frac: 0.0, _reserved: 0 }; 8];
            for c in sig.chunks(chunk) {
                assert_eq!(ecg_stream_push(h, c.as_ptr(), c.len()), 0);
                loop {
                    let n = ecg_stream_take_beats(h, out.as_mut_ptr(), out.len());
                    assert!(n >= 0, "take_beats 返回 {n}");
                    if n == 0 {
                        break;
                    }
                    for b in &out[..n as usize] {
                        got.push(b.rr_ms);
                    }
                }
            }
            ecg_stream_free(h);

            assert_eq!(got.len(), batch_rr.len(), "RR 条数不一致");
            for (i, (a, b)) in got.iter().zip(batch_rr.iter()).enumerate() {
                assert!(
                    (a - b).abs() < 1e-9,
                    "第 {i} 条 RR 不一致：流式 {a} vs 批处理 {b}"
                );
            }
            assert!(got.len() > 10, "样本太少，没测到东西：{}", got.len());
        }
    }

    #[test]
    fn ffi_handles_and_edges() {
        unsafe {
            // NULL 句柄
            assert_eq!(ecg_stream_push(std::ptr::null_mut(), [1.0f32].as_ptr(), 1), -1);
            assert_eq!(ecg_stream_take_beats(std::ptr::null_mut(), std::ptr::null_mut(), 0), -1);
            assert_eq!(ecg_stream_signal_usable(std::ptr::null_mut()), -1);
            assert_eq!(ecg_stream_peak_count(std::ptr::null_mut()), -1);
            ecg_stream_free(std::ptr::null_mut()); // 不应崩

            // 正常句柄 + 空输入
            let h = ecg_stream_new(0);
            assert!(!h.is_null());
            assert_eq!(ecg_stream_push(h, std::ptr::null(), 0), 0);
            assert_eq!(ecg_stream_take_beats(h, std::ptr::null_mut(), 0), 0);
            ecg_stream_mark_gap(h);
            ecg_stream_free(h);

            // NaN 块：整块作废，不应崩
            let h2 = ecg_stream_new(125);
            let bad = [1.0f32, f32::NAN, 2.0];
            assert_eq!(ecg_stream_push(h2, bad.as_ptr(), bad.len()), 0);
            ecg_stream_free(h2);
        }
    }

    #[test]
    fn ffi_time_domain_maps_nan() {
        unsafe {
            let mut td = std::mem::zeroed::<EcgTimeDomain>();
            // NN 不足 → 全 NaN
            let r = ecg_time_domain(std::ptr::null(), 0, &mut td);
            assert_eq!(r, 0);
            assert!(td.sdnn_ms.is_nan() && td.rmssd_ms.is_nan());

            // 正常 NN：800ms 附近 ±20ms 抖动
            let nn: Vec<f64> = (0..200)
                .map(|i| 800.0 + if i % 2 == 0 { 20.0 } else { -20.0 })
                .collect();
            let r = ecg_time_domain(nn.as_ptr(), nn.len(), &mut td);
            assert_eq!(r, 0);
            assert_eq!(td.n_nn, 200);
            // 交替 ±20 → RMSSD = 40
            assert!((td.rmssd_ms - 40.0).abs() < 1e-6, "rmssd = {}", td.rmssd_ms);
            assert!((td.mean_rr_ms - 800.0).abs() < 1e-9);
            assert!(!td.sdnn_ms.is_nan());
        }
    }

    /// 门控版：干净的 1 分钟窗口放行，且 SDNN 与不门控版一致。
    #[test]
    fn ffi_gated_passes_clean_window() {
        unsafe {
            let rr: Vec<f64> = (0..70).map(|i| 850.0 + (i % 5) as f64 * 12.0).collect();
            let mut gated = std::mem::zeroed::<EcgTimeDomain>();
            let mut plain = std::mem::zeroed::<EcgTimeDomain>();
            assert_eq!(ecg_time_domain_gated(rr.as_ptr(), rr.len(), &mut gated), 1);
            assert_eq!(ecg_time_domain(rr.as_ptr(), rr.len(), &mut plain), 0);
            assert_eq!(gated.n_nn, 70);
            assert_eq!(gated.sdnn_ms, plain.sdnn_ms);
        }
    }

    /// 门控版：跨缺口合并的 50 s 间期必须被剔除，而不是算进 SDNN。
    #[test]
    fn ffi_gated_drops_merged_gap_interval() {
        unsafe {
            let clean: Vec<f64> = (0..70).map(|i| 850.0 + (i % 5) as f64 * 12.0).collect();
            let mut base = std::mem::zeroed::<EcgTimeDomain>();
            assert_eq!(ecg_time_domain_gated(clean.as_ptr(), clean.len(), &mut base), 1);

            // 同一个窗口里混进一个 50 s 的缺口合并值（修之前 SDNN 会被抬到上千 ms）
            let mut rr = clean.clone();
            rr.push(50_136.0);
            let mut gated = std::mem::zeroed::<EcgTimeDomain>();
            assert_eq!(ecg_time_domain_gated(rr.as_ptr(), rr.len(), &mut gated), 1);
            assert_eq!(gated.n_nn, 70, "50136 不应计入 NN");
            assert_eq!(gated.sdnn_ms, base.sdnn_ms, "剔除伪迹后应与干净窗口完全一致");
        }
    }

    /// 门控版：数据不够就明确返回 0，调用方据此不写 HealthKit。
    #[test]
    fn ffi_gated_rejects_short_window() {
        unsafe {
            let rr: Vec<f64> = vec![850.0; 10];
            let mut td = std::mem::zeroed::<EcgTimeDomain>();
            assert_eq!(ecg_time_domain_gated(rr.as_ptr(), rr.len(), &mut td), 0);
            assert_eq!(td.n_nn, 0);
            assert_eq!(td.sdnn_ms, 0.0);

            // 参数非法
            assert_eq!(ecg_time_domain_gated(rr.as_ptr(), rr.len(), std::ptr::null_mut()), -1);
        }
    }
}
