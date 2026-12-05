//! 峰序列 → 逐拍 RR 与质量标记（L1 `events` 的语义）。
//!
//! 公式契约见 `nk2/SPEC.md` §1.2，要点：
//! * `rr_ms` = 相邻峰间隔；**末拍无后继 → NaN**
//! * NN 滤波：`250..=2500 ms` 且落在 31 拍滑动中位数 ±50% 内
//! * `quality` = `1 - |rr - local_median| / local_median`，clamp `[0,1]`（**滑动**中位数，
//!   不是全记录中位数——旧口径是 bug，见 SPEC）
//! * `rr_ratio_local` = `rr / local_median`
//! * `missed_beat_suspect` = `rr_ratio_local > 1.8 && !is_nn`
//!
//! 滑动中位数口径必须与 `nk2/pipeline/metrics.py::rolling_median` 一致：
//! **窗口 31 拍，边界用边缘值填充**（`np.pad(mode="edge")` + 滑动窗口），
//! 序列短于 31 拍时全部取全序列中位数。注意这**不是**"截断窗口"——两者在
//! 序列开头几个拍上数值不同（如 `[x0,x1,...]` 的 `i=1`，边缘填充会得到
//! `x[1]`，而截断窗口会得到 `median(x[0..i+15])`）。
//!
//! ## 与 `nk2` / `types.rs` 的口径说明
//!
//! 1. **末拍**：`types.rs::Beat` 的契约是"末拍无后继，`rr_ms` 存 NaN"，所以本模块
//!    返回 `peaks.len()` 个 `Beat`（末拍是唯一 `rr_ms` 非有限的那一个）。Python
//!    `build_events.py` 的 L1 表只写 `n_peaks-1` 行（末拍不进表）——**写 parquet 的
//!    一侧负责跳过 `rr_ms` 非有限的拍**，行数即与 Python 同形。
//! 2. **`artifact_suspect` 恒为 `false`**（维护者裁决 2026-10-29）：`nk2/SPEC.md` §1.2
//!    的真实口径是波形侧 `prominence_ratio < 0.50`，需要 QRS 突出度，不在本模块输入里；
//!    早期 `types.rs` 注释把它错写成 `rr_ratio_local < 0.50`。用 RR 代理填会造成
//!    "同一列名、两套公式"的静默混用，所以这里**不猜**：一律 `false`，parquet 层写
//!    NULL 表示"未知"，等 L1 形态学证据补齐后再接真口径。`rr_ratio_local` 仍然计算
//!    （它是独立的契约列，诊断漏检/早搏用），但不再冒充 `artifact_suspect`。

use crate::types::{Beat, Beats, Peaks, RecordMeta};

/// 滑动中位数窗口（拍数）。
pub const MEDIAN_WIN: usize = 31;
/// NN 下限（ms）。
pub const NN_MIN_MS: f64 = 250.0;
/// NN 上限（ms）。
pub const NN_MAX_MS: f64 = 2500.0;
/// 偏离局部中位数多少比例判为异常（NN 过滤）。
pub const MEDIAN_TOL: f64 = 0.50;
/// 疑似漏检：RR > 该倍数 × 局部中位数（且未通过 NN）。
pub const MISSED_BEAT_RATIO: f64 = 1.8;

/// `np.median` 语义：排序后取中位（偶数长度取中间两个的均值）。
fn median(xs: &[f64]) -> f64 {
    let n = xs.len();
    if n == 0 {
        return f64::NAN;
    }
    let mut v = xs.to_vec();
    v.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    if n % 2 == 1 {
        v[(n - 1) / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

/// 滑动中位数，口径与 `nk2/pipeline/metrics.py::rolling_median` 逐位一致。
///
/// * `x.len() >= w`：`np.pad(x, w//2, mode="edge")` 上的 31 点滑动窗口中位数；
/// * `x.len() < w`：整段都取 `np.median(x)`；
/// * 空输入返回空。
pub fn rolling_median(x: &[f64], w: usize) -> Vec<f64> {
    let n = x.len();
    if n == 0 {
        return Vec::new();
    }
    let w = w.max(1);
    if n < w {
        let m = median(x);
        return vec![m; n];
    }
    let pad = w / 2;
    let mut out = Vec::with_capacity(n);
    let mut win: Vec<f64> = Vec::with_capacity(w);
    for i in 0..n {
        win.clear();
        for j in 0..w {
            // xp = [x0; pad] ++ x ++ [x_{n-1}; pad]，窗口 i..i+w 映射回 x 的下标
            let k = (i + j) as i64 - pad as i64;
            let k = k.clamp(0, n as i64 - 1) as usize;
            win.push(x[k]);
        }
        win.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        out.push(win[w / 2]);
    }
    out
}

/// 由峰 + 元信息生成逐拍序列。
///
/// `rr_ms[i]` 是第 `i` 拍 → 第 `i+1` 拍的间期（`(pos[i+1]-pos[i]) * 1000/fs`，
/// 与 `nk2/pipeline/build_events.py` 的 `np.diff(pk_f) * (1000.0 / FS)` 同式）。
/// `is_nn` / `quality` / `rr_ratio_local` / 局部中位数都在**整条记录的 RR 序列**
/// 上算一次（不是逐窗重算），窗口统计直接复用。
pub fn build_beats(meta: &RecordMeta, peaks: &Peaks) -> Beats {
    let n = peaks.len();
    let fs = if meta.fs == 0 { 125 } else { meta.fs };
    let step_ms = 1000.0 / fs as f64;

    let mut beats = Vec::with_capacity(n);
    if n == 0 {
        return Beats { beats };
    }

    // 逐拍绝对亚采样位置（样本）
    let mut pos = Vec::with_capacity(n);
    for i in 0..n {
        pos.push(peaks.index[i] as f64 + peaks.frac[i] as f64);
    }

    // 间期序列（长度 n-1）
    let mut rr: Vec<f64> = Vec::with_capacity(n.saturating_sub(1));
    for i in 0..n.saturating_sub(1) {
        rr.push((pos[i + 1] - pos[i]) * step_ms);
    }
    let med = rolling_median(&rr, MEDIAN_WIN);

    for i in 0..n {
        let ts = meta.t0_unix_ms + (pos[i] * step_ms).round_ties_even() as i64;
        let peak_index = peaks.index[i];
        let peak_frac = peaks.frac[i];
        if i + 1 == n {
            // 末拍：无后继 RR（NaN）。没有 RR 就没有局部节律，quality/ratio/中位数
            // 无定义，统一置 NaN；标记位 false。统计请按 `rr_ms.is_finite()` 过滤。
            beats.push(Beat {
                peak_index,
                peak_frac,
                r_peak_ts_ms: ts,
                rr_ms: f32::NAN,
                is_nn: false,
                quality: f32::NAN,
                rr_ratio_local: f32::NAN,
                rr_local_median_ms: f32::NAN,
                artifact_suspect: false,
                missed_beat_suspect: false,
                ..Default::default()
            });
            continue;
        }
        let r = rr[i];
        let m = med[i];
        let denom = m.max(1.0); // Python: np.maximum(med, 1.0)
        let quality = (1.0 - (r - m).abs() / denom).clamp(0.0, 1.0);
        let ratio = r / m.max(1e-9); // Python: np.maximum(med31, 1e-9)
        let is_nn = r >= NN_MIN_MS && r <= NN_MAX_MS && (r - m).abs() <= MEDIAN_TOL * m;
        beats.push(Beat {
            peak_index,
            peak_frac,
            r_peak_ts_ms: ts,
            rr_ms: r as f32,
            is_nn,
            quality: quality as f32,
            rr_ratio_local: ratio as f32,
            rr_local_median_ms: m as f32,
            // 波形侧 prominence_ratio 不在本模块输入里；不拿 RR 代理冒充（见模块文档）
            artifact_suspect: false,
            missed_beat_suspect: ratio > MISSED_BEAT_RATIO && !is_nn,
            ..Default::default()
        });
    }

    Beats { beats }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peaks_from_rr(rr_ms: &[f64], fs: f64) -> Peaks {
        // 位置（样本）：从 1000.0 起，按 RR 累加；frac 固定 0
        let step = fs / 1000.0;
        let mut pos = 1000.0_f64;
        let mut index = Vec::new();
        let mut frac = Vec::new();
        index.push(pos as u32);
        frac.push(0.0f32);
        for &r in rr_ms {
            pos += r * step;
            // 取最近整数位置 + 小数（与检测器输出形态一致）
            let base = pos.floor();
            index.push(base as u32);
            frac.push((pos - base) as f32);
        }
        Peaks { index, frac }
    }

    fn meta() -> RecordMeta {
        RecordMeta::new("R20261017222040")
    }

    #[test]
    fn rolling_median_matches_numpy_edge_padding() {
        // 期望值由 .venv (numpy 2.5.4) 按 nk2/pipeline/metrics.py::rolling_median 算出
        let rr: Vec<f64> = (0..31).map(|i| 800.0 + (i % 7) as f64 * 10.0).collect();
        let m = rolling_median(&rr, 31);
        let expect = [
            800.0, 800.0, 800.0, 810.0, 810.0, 810.0, 810.0, 810.0, 820.0, 820.0, 820.0, 820.0,
            830.0, 830.0, 830.0, 830.0, 830.0, 830.0, 830.0, 820.0, 820.0, 820.0, 820.0, 820.0,
            820.0, 820.0, 820.0, 820.0, 820.0, 820.0, 820.0,
        ];
        assert_eq!(m.len(), 31);
        for (i, e) in expect.iter().enumerate() {
            assert_eq!(m[i], *e, "med[{i}]");
        }

        // 70 拍：首 10 / 中 5 / 末 10
        let rr70: Vec<f64> = (0..70).map(|i| 800.0 + (i % 7) as f64 * 10.0).collect();
        let m70 = rolling_median(&rr70, 31);
        let first10 = [800.0, 800.0, 800.0, 810.0, 810.0, 810.0, 810.0, 810.0, 820.0, 820.0];
        let mid = [830.0, 830.0, 830.0, 830.0, 830.0];
        let last10 = [840.0, 840.0, 850.0, 850.0, 850.0, 850.0, 850.0, 860.0, 860.0, 860.0];
        for (i, e) in first10.iter().enumerate() {
            assert_eq!(m70[i], *e, "m70[{i}]");
        }
        for (i, e) in mid.iter().enumerate() {
            assert_eq!(m70[30 + i], *e, "m70[{}]", 30 + i);
        }
        for (i, e) in last10.iter().enumerate() {
            assert_eq!(m70[60 + i], *e, "m70[{}]", 60 + i);
        }
    }

    #[test]
    fn rolling_median_short_sequence_is_global_median() {
        let rr = [800.0, 810.0, 790.0, 1200.0, 805.0];
        let m = rolling_median(&rr, 31);
        assert_eq!(m, vec![805.0; 5]);
        // 偶数长度 → 中间两个的均值
        let rr4 = [1.0, 2.0, 3.0, 4.0];
        assert_eq!(median(&rr4), 2.5);
        assert!(rolling_median(&[], 31).is_empty());
    }

    #[test]
    fn flags_match_numpy_reference() {
        // rr = 800*40，第 20 拍 320（0.4x）、第 21 拍 1600（2.0x）
        let mut rr = vec![800.0_f64; 40];
        rr[20] = 320.0;
        rr[21] = 1600.0;
        let pk = peaks_from_rr(&rr, 125.0);
        let beats = build_beats(&meta(), &pk);
        assert_eq!(beats.len(), 41); // 40 个间期 + 末拍
        for i in 0..40 {
            let b = &beats.beats[i];
            // artifact_suspect 恒 false：波形侧 prominence 不在本模块输入里（维护者裁决）
            assert!(!b.artifact_suspect, "artifact_suspect 必须恒为 false");
            if i == 20 {
                assert!(!b.is_nn);
                assert!((b.quality - 0.4).abs() < 1e-6);
                assert!((b.rr_ratio_local - 0.4).abs() < 1e-6);
                // ratio < 0.5 也不冒充 artifact：RR 列与波形列语义不同
                assert!((b.rr_ratio_local as f64) < 0.5);
                assert!(!b.missed_beat_suspect);
            } else if i == 21 {
                assert!(!b.is_nn);
                assert_eq!(b.quality, 0.0);
                assert!((b.rr_ratio_local - 2.0).abs() < 1e-6);
                assert!(b.missed_beat_suspect);
            } else {
                assert!(b.is_nn, "i={i}");
                assert_eq!(b.quality, 1.0);
                assert_eq!(b.rr_local_median_ms, 800.0);
                assert!(!b.artifact_suspect);
                assert!(!b.missed_beat_suspect);
            }
        }
        // 末拍：无 RR
        let last = beats.beats.last().unwrap();
        assert!(last.rr_ms.is_nan());
        assert!(!last.is_nn);
        assert!(last.quality.is_nan());
        assert!(last.rr_local_median_ms.is_nan());
        assert!(!last.artifact_suspect && !last.missed_beat_suspect);
    }

    #[test]
    fn rr_and_timestamps_are_correct() {
        let rr = [1000.0, 1000.0, 1000.0, 1000.0];
        let pk = peaks_from_rr(&rr, 125.0);
        let b = build_beats(&meta(), &pk);
        assert_eq!(b.len(), 5);
        // 起点 1000 样本 @125Hz → t0 + 8000 ms
        let t0 = meta().t0_unix_ms;
        assert_eq!(b.beats[0].r_peak_ts_ms, t0 + 8000);
        for i in 0..4 {
            assert!((b.beats[i].rr_ms - 1000.0).abs() < 1e-3, "rr[{i}]");
            assert!(b.beats[i].is_nn);
        }
        assert!((b.beats[4].r_peak_ts_ms - (t0 + 12000)) <= 1);
        assert!(b.beats[4].rr_ms.is_nan());
        // rr_ms()/nn_ms() 过滤 NaN 后长度 = 4
        assert_eq!(b.rr_ms().len(), 4);
        assert_eq!(b.nn_ms().len(), 4);
        assert_eq!(b.nn_ts_ms().len(), 4);
    }

    #[test]
    fn empty_and_single_peak() {
        assert!(build_beats(&meta(), &Peaks::default()).is_empty());
        let one = Peaks { index: vec![42], frac: vec![0.25] };
        let b = build_beats(&meta(), &one);
        assert_eq!(b.len(), 1);
        assert!(b.beats[0].rr_ms.is_nan());
        assert_eq!(b.beats[0].peak_index, 42);
        assert_eq!(b.beats[0].peak_frac, 0.25);
    }
}
